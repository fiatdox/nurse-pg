import { Context } from 'elysia';
import { nurse, core_kon } from '../db';
import { resolveActor } from '../utils/nursingRecord';
import { sanitizeHTML } from '../utils/sanitize';

/**
 * Dashboard ระบบส่งใบสั่งยา หอผู้ป่วย → ห้องยา
 *
 * คิดทุกตัวเลขในฐานข้อมูลแล้วส่งเฉพาะผลรวม ไม่ส่งรายใบออกไป
 * หน้าจอจึงไม่ได้รับชื่อหรือ HN ผู้ป่วยเลย (ชื่อที่มีคือชื่อเจ้าหน้าที่ผู้ทำงาน)
 *
 * ระยะเวลาทุกตัวเป็นวินาที ให้หน้าจอแปลงเป็นนาทีเอง
 * ใช้มัธยฐาน (P50) กับ P90 ไม่ใช้ค่าเฉลี่ย เพราะใบที่ค้างข้ามเวรใบเดียวดึงค่าเฉลี่ยไปไกล
 * จนอ่านไม่ออกว่างานปกติเร็วแค่ไหน ส่วน P90 บอกว่าใบที่ช้าช้าแค่ไหน
 *
 * ขั้นของใบ (ดู sql/2026-10-19_rx_status_*.sql)
 *   ส่ง (submitted_at) → รับ (ack_at) → คีย์ HIS (completed_at) / จัดยาเสร็จ (prepared_at)
 *   → ตึกมารับ (closed_at เมื่อ status = picked_up)
 *   หรือ ส่งกลับ (rejected_at) → ปิดเรื่อง (closed_at เมื่อ status = closed)
 * คีย์ HIS กับจัดยาสลับลำดับกันได้ จึงวัดทั้งสองจากเวลารับ ไม่ได้วัดต่อกัน
 */

/**
 * เวลาที่ห้องยาควรรับใบ แยกตามความด่วน — ตรงกับ STALE_SECONDS ของหน้าคิวห้องยา
 * ใบที่เกินเวลานี้ขึ้นเตือนสีแดงบนคิว dashboard จึงนับว่า "ไม่ทันเวลา" ด้วยเกณฑ์เดียวกัน
 */
export const RX_SLA_SECONDS = { stat: 5 * 60, discharge: 10 * 60, routine: 20 * 60 } as const;

const MAX_SPAN_DAYS = 366;
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const int = (v: unknown) => Number(v ?? 0);

/** ชุดสถิติระยะเวลาเดียวกันทุกขั้น เขียนที่เดียวจะได้ไม่มีขั้นไหนคิดคนละแบบ */
const durationCols = (col: string) => nurse.unsafe(`
     percentile_cont(0.5) WITHIN GROUP (ORDER BY ${col}) AS ${col}_p50
    ,percentile_cont(0.9) WITHIN GROUP (ORDER BY ${col}) AS ${col}_p90
    ,COUNT(${col})::int AS ${col}_n`);

/*
  เกณฑ์เวลาตามความด่วนเป็นค่าคงที่ในโค้ด ฝังลง SQL ตรง ๆ ได้ ไม่ต้องเป็นพารามิเตอร์
  (พารามิเตอร์ตัวเลขในทุกแขนงของ CASE ทำให้ PG ต้องเดาชนิด ซึ่งพลาดได้)
*/
const slaOf = (col: string) => nurse.unsafe(
    `CASE ${col} WHEN 'stat' THEN ${RX_SLA_SECONDS.stat} WHEN 'discharge' THEN ${RX_SLA_SECONDS.discharge} ELSE ${RX_SLA_SECONDS.routine} END`);

const STAGES = ['t_first', 't_key', 't_prep', 't_lead', 't_pickup', 't_total'] as const;

const pickDurations = (r: Record<string, unknown>) => Object.fromEntries(STAGES.map(s => [s, {
    p50: num(r[`${s}_p50`]),
    p90: num(r[`${s}_p90`]),
    n: int(r[`${s}_n`]),
}]));

/** ช่วงวันที่ ตัวกรอง และใบในช่วงนั้น — ใช้ชุดเดียวกันทั้งหน้าภาพรวมและรายงานตามช่วงเวลา ยอดสองหน้าจะได้ตรงกัน */
const rxScope = (query: unknown) => {
    const q = query as { from?: string; to?: string; wards?: string; priorities?: string } | undefined;

    const today = new Date();
    const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const to = q?.to && RE_DATE.test(q.to) ? q.to : iso(today);
    const from = q?.from && RE_DATE.test(q.from) ? q.from : iso(new Date(today.getTime() - 29 * 86_400_000));

    const span = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (!(span >= 0)) return { error: 'วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด' } as const;
    if (span > MAX_SPAN_DAYS) return { error: `เลือกช่วงได้ไม่เกิน ${MAX_SPAN_DAYS} วัน` } as const;

    const wards = String(q?.wards ?? '').split(',').map(v => Number(v.trim()))
        .filter(v => Number.isInteger(v) && v > 0);
    const prios = String(q?.priorities ?? '').split(',').map(v => v.trim())
        .filter(v => ['routine', 'discharge', 'stat'].includes(v));

    /*
      ต่อเงื่อนไขเฉพาะตอนมีค่า และแปลงวันที่ผ่าน ::text ก่อนเสมอ
      เหตุผลเดียวกับ listRxOrders — พารามิเตอร์ null หาชนิดไม่เจอ และ timestamp ที่ส่งตรง ๆ ถูกเลื่อนเขตเวลา
    */
    const wardCond = wards.length ? nurse`AND o.ward IN ${nurse(wards)}` : nurse``;
    const prioCond = prios.length && prios.length < 3 ? nurse`AND o.priority IN ${nurse(prios)}` : nurse``;

    /*
      ใบในช่วงที่เลือก พร้อมระยะเวลาแต่ละขั้น

      t_first = ส่ง → ห้องยาตอบครั้งแรก (กดรับ หรือส่งกลับ) ใช้วัดว่าทันเวลาไหม
                ใบที่ถูกส่งกลับโดยไม่ได้กดรับก่อนก็ถือว่าห้องยาตอบแล้ว
      t_key   = รับ → คีย์ลง HIS เสร็จ
      t_prep  = รับ → จัดยาเสร็จ
      t_lead  = ส่ง → จัดยาเสร็จ (ตึกมารับได้) — ตัวเลขที่หอรู้สึกจริง
      t_pickup= จัดยาเสร็จ → ตึกมารับ (ยาวางรอที่เคาน์เตอร์นานแค่ไหน)
      t_total = ส่ง → ตึกมารับ

      sla_ok  = true/false ตามเกณฑ์ความด่วน
                ใบที่ยังไม่มีใครตอบ: เกินเวลาแล้ว = false, ยังไม่เกิน = null (ยังตัดสินไม่ได้ ไม่นับ)
    */
    const base = nurse`
        SELECT
             o.rx_order_id, o.ward, o.hn, o.priority, o.status, o.hn_source, o.his_verified,
             o.tube_feed, o.resend_of, o.reject_reason, o.reject_category, o.submitted_at, o.rejected_at,
             o.prepared_at, o.closed_at, o.pickup_from, o.pickup_to,
             o.ack_by, o.ack_by_name, o.completed_by, o.completed_by_name,
             o.prepared_by, o.prepared_by_name, o.closed_by, o.closed_by_name,
             o.rejected_by, o.rejected_by_name,
             w.ward_name,
             EXTRACT(EPOCH FROM (COALESCE(o.ack_at, o.rejected_at) - o.submitted_at))::float8 AS t_first,
             EXTRACT(EPOCH FROM (o.ack_at - o.submitted_at))::float8                         AS t_ack,
             EXTRACT(EPOCH FROM (o.completed_at - o.ack_at))::float8                         AS t_key,
             EXTRACT(EPOCH FROM (o.prepared_at - o.ack_at))::float8                          AS t_prep,
             EXTRACT(EPOCH FROM (o.prepared_at - o.submitted_at))::float8                    AS t_lead,
             EXTRACT(EPOCH FROM (CASE WHEN o.status = 'picked_up' THEN o.closed_at END
                                 - o.prepared_at))::float8                                   AS t_pickup,
             EXTRACT(EPOCH FROM (CASE WHEN o.status = 'picked_up' THEN o.closed_at END
                                 - o.submitted_at))::float8                                  AS t_total,
             CASE
                 WHEN COALESCE(o.ack_at, o.rejected_at) IS NOT NULL
                     THEN EXTRACT(EPOCH FROM (COALESCE(o.ack_at, o.rejected_at) - o.submitted_at))
                          <= ${slaOf('o.priority')}
                 WHEN EXTRACT(EPOCH FROM (LOCALTIMESTAMP - o.submitted_at))
                      > ${slaOf('o.priority')}
                     THEN false
             END AS sla_ok
        FROM rx_orders o
        LEFT JOIN ward w ON w.ward = o.ward
        WHERE o.submitted_at >= ${from}::text::date
          AND o.submitted_at <  ${to}::text::date + 1
          ${wardCond} ${prioCond}`;

    return { from, to, span, wardCond, prioCond, base };
};

const slaCols = () => nurse`
     COUNT(*) FILTER (WHERE sla_ok)::int             AS sla_met
    ,COUNT(*) FILTER (WHERE sla_ok IS NOT NULL)::int AS sla_n`;

const pct = (met: unknown, n: unknown) => (int(n) > 0 ? int(met) / int(n) : null);

export const getRxDashboard = async ({ query, user, set }: Context & { user?: unknown }) => {
    const actor = await resolveActor(user);
    if (!actor) { set.status = 401; return { success: false, message: 'ไม่พบข้อมูลผู้ใช้' }; }

    const scope = rxScope(query);
    if ('error' in scope) { set.status = 400; return { success: false, message: scope.error }; }
    const { from, to, span, wardCond, prioCond, base } = scope;

    try {
        const [
            [summary], byPriority, daily, heat, hourly, byWard, staffRows,
            rejectCats, reasons, hnSource, leadHist, [backlog], [fileStats],
            [pickup], slotHours, [extra],
        ] = await Promise.all([
            nurse`
                WITH b AS (${base})
                SELECT
                     COUNT(*)::int                                                AS orders
                    ,COUNT(DISTINCT hn)::int                                      AS patients
                    ,COUNT(DISTINCT ward)::int                                    AS wards
                    ,COUNT(*) FILTER (WHERE priority = 'stat')::int               AS stat
                    ,COUNT(*) FILTER (WHERE priority = 'discharge')::int          AS discharge
                    ,COUNT(*) FILTER (WHERE priority = 'routine')::int            AS routine
                    ,COUNT(*) FILTER (WHERE rejected_at IS NOT NULL)::int         AS rejected
                    ,COUNT(*) FILTER (WHERE resend_of IS NOT NULL)::int           AS resends
                    ,COUNT(*) FILTER (WHERE status = 'picked_up')::int            AS picked_up
                    ,COUNT(*) FILTER (WHERE status IN ('submitted','acknowledged','completed','prepared'))::int AS open
                    ,COUNT(*) FILTER (WHERE NOT his_verified)::int                AS unverified
                    ,COUNT(*) FILTER (WHERE tube_feed)::int                       AS tube_feed
                    ,${slaCols()}
                    ,${durationCols('t_first')}, ${durationCols('t_key')}, ${durationCols('t_prep')}
                    ,${durationCols('t_lead')}, ${durationCols('t_pickup')}, ${durationCols('t_total')}
                FROM b`,

            nurse`
                WITH b AS (${base})
                SELECT priority
                    ,COUNT(*)::int AS orders
                    ,COUNT(*) FILTER (WHERE rejected_at IS NOT NULL)::int AS rejected
                    ,${slaCols()}
                    ,${durationCols('t_first')}, ${durationCols('t_key')}, ${durationCols('t_prep')}
                    ,${durationCols('t_lead')}, ${durationCols('t_pickup')}, ${durationCols('t_total')}
                FROM b GROUP BY priority`,

            /* วันที่ไม่มีใบต้องอยู่ในกราฟเป็นศูนย์ ไม่ใช่หายไป ไม่งั้นเส้นจะลากข้ามวันหยุดเหมือนงานต่อเนื่อง */
            nurse`
                WITH b AS (${base}),
                days AS (
                    SELECT generate_series(${from}::text::date, ${to}::text::date, INTERVAL '1 day')::date AS d
                )
                SELECT TO_CHAR(days.d, 'YYYY-MM-DD') AS date
                    ,COUNT(b.rx_order_id)::int                                  AS orders
                    ,COUNT(*) FILTER (WHERE b.priority = 'stat')::int           AS stat
                    ,COUNT(*) FILTER (WHERE b.priority = 'discharge')::int      AS discharge
                    ,COUNT(*) FILTER (WHERE b.priority = 'routine')::int        AS routine
                    ,COUNT(*) FILTER (WHERE b.rejected_at IS NOT NULL)::int     AS rejected
                    ,COUNT(*) FILTER (WHERE b.sla_ok)::int                      AS sla_met
                    ,COUNT(*) FILTER (WHERE b.sla_ok IS NOT NULL)::int          AS sla_n
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY b.t_first)     AS t_first_p50
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY b.t_lead)      AS t_lead_p50
                    ,percentile_cont(0.9) WITHIN GROUP (ORDER BY b.t_lead)      AS t_lead_p90
                FROM days
                LEFT JOIN b ON b.submitted_at::date = days.d
                GROUP BY days.d ORDER BY days.d`,

            nurse`
                WITH b AS (${base})
                SELECT EXTRACT(ISODOW FROM submitted_at)::int AS dow
                    ,EXTRACT(HOUR FROM submitted_at)::int     AS hour
                    ,COUNT(*)::int                            AS orders
                FROM b GROUP BY 1, 2`,

            nurse`
                WITH b AS (${base})
                SELECT EXTRACT(HOUR FROM submitted_at)::int AS hour
                    ,COUNT(*)::int AS orders
                    ,${slaCols()}
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY t_first) AS t_first_p50
                    ,percentile_cont(0.9) WITHIN GROUP (ORDER BY t_first) AS t_first_p90
                FROM b GROUP BY 1 ORDER BY 1`,

            nurse`
                WITH b AS (${base})
                SELECT ward, MAX(ward_name) AS ward_name
                    ,COUNT(*)::int                                            AS orders
                    ,COUNT(DISTINCT hn)::int                                  AS patients
                    ,COUNT(*) FILTER (WHERE priority = 'stat')::int           AS stat
                    ,COUNT(*) FILTER (WHERE priority = 'discharge')::int      AS discharge
                    ,COUNT(*) FILTER (WHERE priority = 'routine')::int        AS routine
                    ,COUNT(*) FILTER (WHERE rejected_at IS NOT NULL)::int     AS rejected
                    ,COUNT(*) FILTER (WHERE resend_of IS NOT NULL)::int       AS resends
                    ,COUNT(*) FILTER (WHERE NOT his_verified)::int            AS unverified
                    ,COUNT(*) FILTER (WHERE tube_feed)::int                   AS tube_feed
                    ,${slaCols()}
                    ,${durationCols('t_first')}, ${durationCols('t_lead')}, ${durationCols('t_pickup')}
                    ,COUNT(*) FILTER (WHERE prepared_at IS NOT NULL AND pickup_from IS NOT NULL)::int AS slot_n
                    ,COUNT(*) FILTER (WHERE status = 'picked_up' AND closed_at >= pickup_to)::int     AS slot_late
                    ,COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM rx_order_events e
                        WHERE e.rx_order_id = b.rx_order_id AND e.action = 'consult'))::int          AS consulted
                FROM b GROUP BY ward ORDER BY orders DESC`,

            /*
              ผลงานรายคน — หนึ่งใบมีได้หลายคนทำคนละขั้น จึงแตกเป็นแถวตามบทบาทก่อนแล้วค่อยรวม
              เวลาที่ผูกกับแต่ละบทบาทคือเวลาของขั้นที่คนนั้นกดจบ
            */
            nurse`
                WITH b AS (${base}),
                roles AS (
                    SELECT ack_by AS u, ack_by_name AS n, 'ack' AS role, t_ack AS t FROM b WHERE ack_by IS NOT NULL
                    UNION ALL
                    SELECT completed_by, completed_by_name, 'key', t_key FROM b WHERE completed_by IS NOT NULL
                    UNION ALL
                    SELECT prepared_by, prepared_by_name, 'prep', t_prep FROM b WHERE prepared_by IS NOT NULL
                    UNION ALL
                    SELECT closed_by, closed_by_name, 'handover', t_pickup FROM b
                        WHERE status = 'picked_up' AND closed_by IS NOT NULL
                    UNION ALL
                    SELECT rejected_by, rejected_by_name, 'reject', NULL FROM b WHERE rejected_by IS NOT NULL
                    UNION ALL
                    SELECT e.actor, e.actor_name, 'consult', NULL FROM rx_order_events e
                        JOIN b ON b.rx_order_id = e.rx_order_id WHERE e.action = 'consult'
                )
                SELECT u AS username, MAX(n) AS name
                    ,COUNT(*) FILTER (WHERE role = 'ack')::int       AS ack
                    ,COUNT(*) FILTER (WHERE role = 'key')::int       AS key
                    ,COUNT(*) FILTER (WHERE role = 'prep')::int      AS prep
                    ,COUNT(*) FILTER (WHERE role = 'handover')::int  AS handover
                    ,COUNT(*) FILTER (WHERE role = 'reject')::int    AS reject
                    ,COUNT(*) FILTER (WHERE role = 'consult')::int   AS consult
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY t) FILTER (WHERE role = 'ack')  AS t_ack_p50
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY t) FILTER (WHERE role = 'key')  AS t_key_p50
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY t) FILTER (WHERE role = 'prep') AS t_prep_p50
                FROM roles GROUP BY u ORDER BY COUNT(*) DESC`,

            /* กลุ่มเหตุผลที่ส่งกลับ (สถิติ) · ใบก่อนมีกลุ่ม = null → "ไม่ระบุกลุ่ม" */
            nurse`
                WITH b AS (${base})
                SELECT COALESCE(b.reject_category, 'unspecified') AS category, MAX(rc.label) AS label, COUNT(*)::int AS n
                    ,COUNT(DISTINCT b.ward)::int AS wards
                    ,TO_CHAR(MAX(b.rejected_at), 'YYYY-MM-DD HH24:MI') AS last_at
                FROM b LEFT JOIN rx_reject_categories rc ON rc.code = b.reject_category
                WHERE b.rejected_at IS NOT NULL
                GROUP BY 1 ORDER BY n DESC`,

            /* เหตุผลที่ส่งกลับ — จัดกลุ่มแบบตัดช่องว่างและตัวพิมพ์ เหตุผลเดียวกันที่พิมพ์ต่างกันนิดหน่อยจะรวมกัน */
            nurse`
                WITH b AS (${base})
                SELECT MAX(reject_reason) AS reason, COUNT(*)::int AS n
                    ,TO_CHAR(MAX(rejected_at), 'YYYY-MM-DD HH24:MI') AS last_at
                FROM b WHERE rejected_at IS NOT NULL AND reject_reason IS NOT NULL
                GROUP BY LOWER(REGEXP_REPLACE(TRIM(reject_reason), '\\s+', ' ', 'g'))
                ORDER BY n DESC, last_at DESC LIMIT 15`,

            nurse`
                WITH b AS (${base})
                SELECT hn_source
                    ,COUNT(*)::int AS orders
                    ,COUNT(*) FILTER (WHERE his_verified)::int AS verified
                    ,COUNT(*) FILTER (WHERE rejected_at IS NOT NULL)::int AS rejected
                FROM b GROUP BY hn_source`,

            /* ช่วงเวลา ส่ง → จัดยาเสร็จ เป็นนาที ขอบช่วงตั้งให้อ่านง่าย ไม่ใช่เท่ากันทุกช่อง */
            nurse`
                WITH b AS (${base})
                SELECT bucket, COUNT(*)::int AS n FROM (
                    SELECT CASE
                        WHEN t_lead < 600   THEN 0
                        WHEN t_lead < 1200  THEN 1
                        WHEN t_lead < 1800  THEN 2
                        WHEN t_lead < 2700  THEN 3
                        WHEN t_lead < 3600  THEN 4
                        WHEN t_lead < 5400  THEN 5
                        WHEN t_lead < 7200  THEN 6
                        ELSE 7 END AS bucket
                    FROM b WHERE t_lead IS NOT NULL
                ) x GROUP BY bucket ORDER BY bucket`,

            /*
              งานค้างตอนนี้ — ไม่ขึ้นกับช่วงวันที่ที่เลือก (ใบค้างจากเมื่อวานก็ยังเป็นงานที่ต้องทำ)
              แต่ยังกรองตามตึกและความด่วนที่เลือก
            */
            nurse`
                SELECT
                     COUNT(*) FILTER (WHERE status = 'submitted')::int     AS waiting
                    ,COUNT(*) FILTER (WHERE status = 'acknowledged')::int  AS working
                    ,COUNT(*) FILTER (WHERE status = 'completed')::int     AS keyed
                    ,COUNT(*) FILTER (WHERE status = 'prepared')::int      AS ready
                    ,COUNT(*) FILTER (WHERE status = 'rejected')::int      AS rejected_open
                    ,COUNT(*) FILTER (WHERE status = 'submitted' AND
                        EXTRACT(EPOCH FROM (LOCALTIMESTAMP - submitted_at)) >
                        ${slaOf('o.priority')})::int AS overdue
                    ,MAX(EXTRACT(EPOCH FROM (LOCALTIMESTAMP - submitted_at)))
                        FILTER (WHERE status = 'submitted')::float8         AS oldest_waiting
                    ,MAX(EXTRACT(EPOCH FROM (LOCALTIMESTAMP - prepared_at)))
                        FILTER (WHERE status = 'prepared')::float8          AS oldest_ready
                FROM rx_orders o
                WHERE status IN ('submitted','acknowledged','completed','prepared','rejected')
                  ${wardCond} ${prioCond}`,

            /* หน้าเอกสารต่อใบ และการเปิดดูไฟล์ (ห้องยาเปิดดูซ้ำบ่อยแปลว่าภาพอ่านยาก) */
            nurse`
                WITH b AS (${base})
                SELECT
                     (SELECT COUNT(*) FROM rx_order_files f WHERE f.rx_order_id IN (SELECT rx_order_id FROM b))::int AS files
                    ,(SELECT COUNT(*) FROM rx_order_events e
                        WHERE e.action = 'view_file' AND e.rx_order_id IN (SELECT rx_order_id FROM b))::int AS views`,

            /*
              รอบรับยา (sql/2026-11-21_rx_pickup_slot.sql) — นับเฉพาะใบที่จัดยาเสร็จแล้ว
              มารับในรอบ = ตึกกดรับระหว่างรอบ · มาก่อนรอบเริ่มนับแยกเป็น "มาก่อนรอบ"
              เลยรอบ    = กดรับหลังรอบจบ · ยังไม่มารับและเลยรอบแล้ว = ใบที่ห้องยาควรโทรตาม
              บันทึกย้อนหลัง = รอบเริ่มก่อนชั่วโมงที่จัดยาเสร็จ (จัดเสร็จแล้วลืมกด มาบันทึกทีหลัง)
              เปลี่ยนรอบ = เหตุการณ์ set_pickup_slot ที่มีรอบเดิม · ไม่มีรอบเดิม = ตอนจัดเสร็จยังไม่เลือก มาเลือกทีหลัง
            */
            nurse`
                WITH b AS (${base}), p AS (SELECT * FROM b WHERE prepared_at IS NOT NULL),
                ev AS (
                    SELECT e.detail ->> 'previous' AS previous FROM rx_order_events e
                    WHERE e.action = 'set_pickup_slot' AND e.rx_order_id IN (SELECT rx_order_id FROM b)
                )
                SELECT
                     COUNT(*)::int                                                                  AS prepared
                    ,COUNT(*) FILTER (WHERE pickup_from IS NOT NULL)::int                           AS with_slot
                    ,COUNT(*) FILTER (WHERE pickup_from < date_trunc('hour', prepared_at))::int    AS retro
                    ,COUNT(*) FILTER (WHERE status = 'picked_up' AND closed_at < pickup_from)::int AS early
                    ,COUNT(*) FILTER (WHERE status = 'picked_up' AND closed_at >= pickup_from
                                                                AND closed_at <  pickup_to)::int   AS on_time
                    ,COUNT(*) FILTER (WHERE status = 'picked_up' AND closed_at >= pickup_to)::int  AS late
                    ,COUNT(*) FILTER (WHERE status = 'prepared' AND LOCALTIMESTAMP >= pickup_to)::int AS overdue
                    ,COUNT(*) FILTER (WHERE status = 'prepared' AND LOCALTIMESTAMP <  pickup_to)::int AS upcoming
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (closed_at - pickup_to)))
                        FILTER (WHERE status = 'picked_up' AND closed_at >= pickup_to)              AS late_p50
                    ,percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (closed_at - pickup_to)))
                        FILTER (WHERE status = 'picked_up' AND closed_at >= pickup_to)              AS late_p90
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY t_pickup) FILTER (WHERE pickup_from IS NOT NULL) AS t_pickup_slot_p50
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY t_pickup) FILTER (WHERE pickup_from IS NULL)     AS t_pickup_none_p50
                    ,(SELECT COUNT(*) FROM ev WHERE previous IS NOT NULL)::int                      AS changes
                    ,(SELECT COUNT(*) FROM ev WHERE previous IS NULL)::int                          AS assigned_later
                FROM p`,

            /* รอบไหนมีใบมาก และรอบไหนตึกมาไม่ทัน — ใช้วางรอบให้ตรงกับเวลาที่ตึกมารับได้จริง */
            nurse`
                WITH b AS (${base})
                SELECT EXTRACT(HOUR FROM pickup_from)::int AS hour
                    ,COUNT(*)::int AS n
                    ,COUNT(*) FILTER (WHERE status = 'picked_up' AND closed_at <  pickup_to)::int AS on_time
                    ,COUNT(*) FILTER (WHERE status = 'picked_up' AND closed_at >= pickup_to)::int AS late
                FROM b WHERE prepared_at IS NOT NULL AND pickup_from IS NOT NULL
                GROUP BY 1 ORDER BY 1`,

            /* ปรึกษาแพทย์ (action = consult) และแก้ HN หลังส่ง (action = edit_hn) */
            nurse`
                WITH b AS (${base}),
                e AS (
                    SELECT e.action, e.rx_order_id FROM rx_order_events e
                    WHERE e.action IN ('consult', 'edit_hn') AND e.rx_order_id IN (SELECT rx_order_id FROM b)
                )
                SELECT
                     COUNT(*) FILTER (WHERE action = 'consult')::int                     AS consults
                    ,COUNT(DISTINCT rx_order_id) FILTER (WHERE action = 'consult')::int  AS consult_orders
                    ,COUNT(*) FILTER (WHERE action = 'edit_hn')::int                     AS hn_edits
                    ,COUNT(DISTINCT rx_order_id) FILTER (WHERE action = 'edit_hn')::int  AS hn_edit_orders
                FROM e`,
        ]);

        return {
            success: true,
            data: {
                range: { from, to, days: span + 1 },
                sla_seconds: RX_SLA_SECONDS,
                summary: {
                    orders: int(summary.orders),
                    patients: int(summary.patients),
                    wards: int(summary.wards),
                    by_priority: { stat: int(summary.stat), discharge: int(summary.discharge), routine: int(summary.routine) },
                    rejected: int(summary.rejected),
                    resends: int(summary.resends),
                    picked_up: int(summary.picked_up),
                    open: int(summary.open),
                    unverified: int(summary.unverified),
                    tube_feed: int(summary.tube_feed),
                    sla: { met: int(summary.sla_met), n: int(summary.sla_n), rate: pct(summary.sla_met, summary.sla_n) },
                    durations: pickDurations(summary),
                    files: int(fileStats?.files),
                    file_views: int(fileStats?.views),
                    consults: int(extra?.consults),
                    consult_orders: int(extra?.consult_orders),
                    hn_edits: int(extra?.hn_edits),
                    hn_edit_orders: int(extra?.hn_edit_orders),
                },
                pickup: {
                    prepared: int(pickup?.prepared),
                    with_slot: int(pickup?.with_slot),
                    retro: int(pickup?.retro),
                    early: int(pickup?.early),
                    on_time: int(pickup?.on_time),
                    late: int(pickup?.late),
                    overdue: int(pickup?.overdue),
                    upcoming: int(pickup?.upcoming),
                    late_by: { p50: num(pickup?.late_p50), p90: num(pickup?.late_p90) },
                    t_pickup_slot_p50: num(pickup?.t_pickup_slot_p50),
                    t_pickup_none_p50: num(pickup?.t_pickup_none_p50),
                    changes: int(pickup?.changes),
                    assigned_later: int(pickup?.assigned_later),
                },
                slot_hours: slotHours.map(r => ({ hour: int(r.hour), n: int(r.n), on_time: int(r.on_time), late: int(r.late) })),
                by_priority: byPriority.map(r => ({
                    priority: String(r.priority),
                    orders: int(r.orders),
                    rejected: int(r.rejected),
                    sla: { met: int(r.sla_met), n: int(r.sla_n), rate: pct(r.sla_met, r.sla_n) },
                    durations: pickDurations(r),
                })),
                daily: daily.map(r => ({
                    date: String(r.date),
                    orders: int(r.orders),
                    stat: int(r.stat), discharge: int(r.discharge), routine: int(r.routine),
                    rejected: int(r.rejected),
                    sla: { met: int(r.sla_met), n: int(r.sla_n), rate: pct(r.sla_met, r.sla_n) },
                    t_first_p50: num(r.t_first_p50),
                    t_lead_p50: num(r.t_lead_p50),
                    t_lead_p90: num(r.t_lead_p90),
                })),
                heatmap: heat.map(r => ({ dow: int(r.dow), hour: int(r.hour), orders: int(r.orders) })),
                hourly: hourly.map(r => ({
                    hour: int(r.hour),
                    orders: int(r.orders),
                    sla: { met: int(r.sla_met), n: int(r.sla_n), rate: pct(r.sla_met, r.sla_n) },
                    t_first_p50: num(r.t_first_p50),
                    t_first_p90: num(r.t_first_p90),
                })),
                by_ward: byWard.map(r => ({
                    ward: int(r.ward),
                    ward_name: sanitizeHTML(String(r.ward_name ?? `หอ ${r.ward}`)),
                    orders: int(r.orders),
                    patients: int(r.patients),
                    stat: int(r.stat), discharge: int(r.discharge), routine: int(r.routine),
                    rejected: int(r.rejected),
                    resends: int(r.resends),
                    unverified: int(r.unverified),
                    tube_feed: int(r.tube_feed),
                    sla: { met: int(r.sla_met), n: int(r.sla_n), rate: pct(r.sla_met, r.sla_n) },
                    t_first: { p50: num(r.t_first_p50), p90: num(r.t_first_p90) },
                    t_lead: { p50: num(r.t_lead_p50), p90: num(r.t_lead_p90) },
                    t_pickup: { p50: num(r.t_pickup_p50), p90: num(r.t_pickup_p90) },
                    slot_n: int(r.slot_n),
                    slot_late: int(r.slot_late),
                    consulted: int(r.consulted),
                })),
                by_staff: staffRows.map(r => ({
                    username: String(r.username),
                    name: sanitizeHTML(String(r.name ?? r.username)),
                    ack: int(r.ack), key: int(r.key), prep: int(r.prep),
                    handover: int(r.handover), reject: int(r.reject), consult: int(r.consult),
                    t_ack_p50: num(r.t_ack_p50),
                    t_key_p50: num(r.t_key_p50),
                    t_prep_p50: num(r.t_prep_p50),
                })),
                reject_categories: rejectCats.map(r => {
                    const code = String(r.category);
                    return {
                        category: code,
                        label: code === 'unspecified' ? 'ไม่ระบุกลุ่ม (ใบก่อนมีกลุ่ม)' : sanitizeHTML(String(r.label ?? code)),
                        n: int(r.n),
                        wards: int(r.wards),
                        last_at: r.last_at,
                    };
                }),
                reject_reasons: reasons.map(r => ({
                    reason: sanitizeHTML(String(r.reason ?? '')),
                    n: int(r.n),
                    last_at: r.last_at,
                })),
                hn_source: hnSource.map(r => ({
                    source: String(r.hn_source),
                    orders: int(r.orders),
                    verified: int(r.verified),
                    rejected: int(r.rejected),
                })),
                lead_histogram: leadHist.map(r => ({ bucket: int(r.bucket), n: int(r.n) })),
                backlog: {
                    waiting: int(backlog?.waiting),
                    working: int(backlog?.working),
                    keyed: int(backlog?.keyed),
                    ready: int(backlog?.ready),
                    rejected_open: int(backlog?.rejected_open),
                    overdue: int(backlog?.overdue),
                    oldest_waiting: num(backlog?.oldest_waiting),
                    oldest_ready: num(backlog?.oldest_ready),
                },
            },
        };
    } catch (error) {
        console.error('Rx dashboard error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/* ───────────────────────── รายงานใบสั่งยาตามช่วงเวลา ───────────────────────── */

/** เวรตามเวลาที่ใบเข้า ใช้ขอบเดียวกับทั้งระบบ: ดึก 00–08 · เช้า 08–16 · บ่าย 16–24 */
const SHIFT_KEYS = ['night', 'day', 'evening'] as const;
type ShiftKey = (typeof SHIFT_KEYS)[number];
const shiftOf = (hour: number): ShiftKey => SHIFT_KEYS[Math.min(2, Math.floor(hour / 8))];

/** ชนิดวัน: ทุกวัน / วันทำการ / วันหยุด (เสาร์ อาทิตย์ และวันหยุดที่ประกาศใน hr_holidays) */
const DAY_KEYS = ['all', 'work', 'off'] as const;

/** อ่านวันหยุดไม่ได้ (คนละฐาน) รายงานยังต้องออกได้ ใช้เฉพาะเสาร์–อาทิตย์ แล้วบอกหน้าจอว่าไม่ได้รวมวันหยุดประกาศ */
const loadHolidays = async (from: string, to: string) => {
    try {
        const rows = await core_kon`
            SELECT DISTINCT TO_CHAR(holiday_date, 'YYYY-MM-DD') AS d
            FROM core_kon.hr_holidays
            WHERE is_active AND holiday_date >= ${from}::text::date AND holiday_date <= ${to}::text::date`;
        return { holidays: rows.map(r => String(r.d)), holidaysReady: true };
    } catch (error) {
        console.error('Rx report: holidays unavailable:', error);
        return { holidays: [] as string[], holidaysReady: false };
    }
};

/** CTE b (ใบในช่วง) และ x (ใบ + วันที่ ชั่วโมง เวร วันหยุด ตามเวลาที่หอส่ง) */
const slotted = (base: Extract<ReturnType<typeof rxScope>, { base: unknown }>['base'], holidays: string[]) => nurse`
        b AS (${base}),
        x AS (
            SELECT b.*
                ,TO_CHAR(b.submitted_at, 'YYYY-MM-DD')              AS d
                ,EXTRACT(HOUR FROM b.submitted_at)::int             AS hour
                ,(EXTRACT(HOUR FROM b.submitted_at)::int / 8)       AS shift
                ,(EXTRACT(ISODOW FROM b.submitted_at) >= 6
                    OR TO_CHAR(b.submitted_at, 'YYYY-MM-DD') = ANY(${holidays}::text[])) AS off
            FROM b
        )`;

/**
 * ใบสั่งยาเข้าแต่ละช่วงเวลา เป็นใบแบบไหน (GET /rx/dashboard/arrivals)
 *
 * ตอบว่า ช่วงนี้ใบเข้าเท่าไหร่ ด่วนแค่ไหน ส่งมาแบบไหน (PDF/ภาพ · HN อ่านจากภาพ/พิมพ์เอง · NG-Tube · ฉบับแก้) มาจากหอไหน
 * และห้องยารับทันไหม แยกวันทำการกับวันหยุด เพราะสองแบบนี้ใบเข้าคนละเวลากัน รวมกันแล้วอ่านผิด
 *
 * มัธยฐานและ P90 รวมกันทีหลังไม่ได้ จึงคิดที่นี่ทุกระดับ (รายเวร รายชั่วโมง ทั้งหมด × ชนิดวัน) ด้วย GROUPING SETS
 * ส่งเฉพาะผลรวม ไม่มีรายใบหรือข้อมูลผู้ป่วย
 */
export const getRxArrivals = async ({ query, user, set }: Context & { user?: unknown }) => {
    const actor = await resolveActor(user);
    if (!actor) { set.status = 401; return { success: false, message: 'ไม่พบข้อมูลผู้ใช้' }; }

    const scope = rxScope(query);
    if ('error' in scope) { set.status = 400; return { success: false, message: scope.error }; }
    const { from, to, base } = scope;

    const { holidays, holidaysReady } = await loadHolidays(from, to);

    const mix = nurse`
         COUNT(*)::int                                          AS orders
        ,COUNT(*) FILTER (WHERE priority = 'stat')::int         AS stat
        ,COUNT(*) FILTER (WHERE priority = 'discharge')::int    AS discharge
        ,COUNT(*) FILTER (WHERE priority = 'routine')::int      AS routine`;

    const x = slotted(base, holidays);

    try {
        const [profile, byDayHour, wardHour, dowHour, [first]] = await Promise.all([
            nurse`
                WITH ${x},
                f AS (
                    SELECT rx_order_id, COUNT(*)::int AS pages, BOOL_OR(mime_type = 'application/pdf') AS pdf
                    FROM rx_order_files WHERE rx_order_id IN (SELECT rx_order_id FROM b)
                    GROUP BY rx_order_id
                )
                SELECT
                     CASE WHEN GROUPING(off) = 1 THEN 'all' WHEN off THEN 'off' ELSE 'work' END AS day_type
                    ,CASE WHEN GROUPING(hour) = 0 THEN 'hour' WHEN GROUPING(shift) = 0 THEN 'shift' ELSE 'total' END AS grain
                    ,shift, hour
                    ,${mix}
                    ,COUNT(DISTINCT hn)::int                               AS patients
                    ,COUNT(DISTINCT ward)::int                             AS wards
                    ,COUNT(*) FILTER (WHERE tube_feed)::int                AS tube_feed
                    ,COUNT(*) FILTER (WHERE resend_of IS NOT NULL)::int    AS resends
                    ,COUNT(*) FILTER (WHERE rejected_at IS NOT NULL)::int  AS rejected
                    ,COUNT(*) FILTER (WHERE hn_source = 'manual')::int     AS hn_manual
                    ,COUNT(*) FILTER (WHERE f.pdf)::int                    AS file_pdf
                    ,COUNT(*) FILTER (WHERE f.pdf = false)::int            AS file_image
                    ,COALESCE(SUM(f.pages), 0)::int                        AS pages
                    ,${slaCols()}
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY t_first)  AS t_first_p50
                    ,percentile_cont(0.9) WITHIN GROUP (ORDER BY t_first)  AS t_first_p90
                    ,percentile_cont(0.5) WITHIN GROUP (ORDER BY t_lead)   AS t_lead_p50
                    ,percentile_cont(0.9) WITHIN GROUP (ORDER BY t_lead)   AS t_lead_p90
                FROM x LEFT JOIN f USING (rx_order_id)
                GROUP BY GROUPING SETS ((), (off), (shift), (off, shift), (hour), (off, hour))`,

            nurse`WITH ${x} SELECT d, off, hour, ${mix} FROM x GROUP BY d, off, hour ORDER BY d, hour`,

            nurse`
                WITH ${x}
                SELECT ward, MAX(ward_name) AS ward_name, off, hour, ${mix}
                FROM x GROUP BY ward, off, hour`,

            nurse`
                WITH ${x}
                SELECT EXTRACT(ISODOW FROM submitted_at)::int AS dow, hour, ${mix}
                FROM x GROUP BY 1, 2`,

            /* วันที่เริ่มใช้ระบบ และวันนี้ตามเวลาฐานข้อมูล */
            nurse`
                SELECT TO_CHAR(MIN(submitted_at), 'YYYY-MM-DD') AS d, TO_CHAR(LOCALTIMESTAMP, 'YYYY-MM-DD') AS today
                FROM rx_orders`,
        ]);

        /*
          ตัวหารของ "เฉลี่ยต่อวัน" = วันปฏิทินที่มีระบบใช้จริง
          วันก่อนเริ่มใช้ระบบและวันที่ยังมาไม่ถึงไม่นับ ไม่งั้นค่าเฉลี่ยต่ำกว่าจริง
          ส่วนวันที่ใช้ระบบแล้วแต่ไม่มีใบ ต้องนับเป็นศูนย์
        */
        const start = first?.d && String(first.d) > from ? String(first.d) : from;
        const end = first?.today && String(first.today) < to ? String(first.today) : to;
        const off = new Set(holidays);
        const calendar: { d: string; off: boolean }[] = [];
        for (let ms = Date.parse(start); ms <= Date.parse(end); ms += 86_400_000) {
            const day = new Date(ms);
            const d = day.toISOString().slice(0, 10);
            const wd = day.getUTCDay();
            calendar.push({ d, off: wd === 0 || wd === 6 || off.has(d) });
        }
        const days = {
            all: calendar.length,
            work: calendar.filter(c => !c.off).length,
            off: calendar.filter(c => c.off).length,
        };

        const counts = (r: Record<string, unknown>) => ({
            orders: int(r.orders), stat: int(r.stat), discharge: int(r.discharge), routine: int(r.routine),
        });

        /* รายวัน × เวร รวมจากรายชั่วโมง และวันที่ใบเข้ามากที่สุดของแต่ละช่วง */
        const zero = () => ({ orders: 0, stat: 0, discharge: 0, routine: 0 });
        const byDate = new Map(calendar.map(c => [c.d, {
            date: c.d, off: c.off, night: zero(), day: zero(), evening: zero(),
        }]));
        const peak = new Map<string, { n: number; date: string }>();
        const bump = (key: string, n: number, date: string) => {
            const p = peak.get(key);
            if (!p || n > p.n) peak.set(key, { n, date });
        };
        for (const r of byDayHour) {
            const row = byDate.get(String(r.d));
            const c = counts(r);
            if (row) {
                const cell = row[shiftOf(int(r.hour))];
                cell.orders += c.orders; cell.stat += c.stat; cell.discharge += c.discharge; cell.routine += c.routine;
            }
            for (const t of ['all', r.off ? 'off' : 'work']) bump(`${t}|hour|${int(r.hour)}`, c.orders, String(r.d));
        }
        for (const row of byDate.values()) {
            for (const t of ['all', row.off ? 'off' : 'work']) {
                SHIFT_KEYS.forEach((k, i) => { if (row[k].orders) bump(`${t}|shift|${i}`, row[k].orders, row.date); });
                const sum = SHIFT_KEYS.reduce((a, k) => a + row[k].orders, 0);
                if (sum) bump(`${t}|total|`, sum, row.date);
            }
        }

        const shape = (r: Record<string, unknown>) => {
            const grain = String(r.grain);
            const slot = grain === 'hour' ? int(r.hour) : grain === 'shift' ? int(r.shift) : null;
            const p = peak.get(`${r.day_type}|${grain}|${slot ?? ''}`);
            return {
                slot,
                ...counts(r),
                patients: int(r.patients), wards: int(r.wards),
                tube_feed: int(r.tube_feed), resends: int(r.resends), rejected: int(r.rejected),
                hn_manual: int(r.hn_manual),
                file_pdf: int(r.file_pdf), file_image: int(r.file_image), pages: int(r.pages),
                sla: { met: int(r.sla_met), n: int(r.sla_n), rate: pct(r.sla_met, r.sla_n) },
                t_first: { p50: num(r.t_first_p50), p90: num(r.t_first_p90) },
                t_lead: { p50: num(r.t_lead_p50), p90: num(r.t_lead_p90) },
                peak: p ?? null,
            };
        };
        const profiles = Object.fromEntries(DAY_KEYS.map(k => {
            const rows = profile.filter(r => r.day_type === k);
            const of = (g: string) => rows.filter(r => r.grain === g).map(shape).sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));
            /* GROUPING SET ว่าง () คืนหนึ่งแถวเสมอแม้ไม่มีใบ แต่ชนิดวันที่ไม่มีใบจะไม่มีแถว */
            return [k, { days: days[k], total: of('total')[0] ?? null, shift: of('shift'), hour: of('hour') }];
        }));

        return {
            success: true,
            data: {
                range: { from, to, counted_from: start, counted_to: end },
                holidays, holidays_ready: holidaysReady,
                sla_seconds: RX_SLA_SECONDS,
                profiles,
                daily: [...byDate.values()],
                ward_hour: wardHour.map(r => ({
                    ward: int(r.ward), ward_name: sanitizeHTML(String(r.ward_name ?? `หอ ${r.ward}`)),
                    off: r.off === true, hour: int(r.hour), ...counts(r),
                })),
                dow_hour: dowHour.map(r => ({ dow: int(r.dow), hour: int(r.hour), ...counts(r) })),
            },
        };
    } catch (error) {
        console.error('Rx arrivals error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/* ───────────────────────── รายงานใบส่งกลับ (ตีกลับ) ───────────────────────── */

/**
 * ใบที่ห้องยาส่งกลับ แยกตามช่วงเวลา × ประเภทที่ส่ง × หอ × กลุ่มเหตุผล (GET /rx/dashboard/rejects)
 *
 * ช่วงเวลานับจากเวลาที่หอส่งใบ ไม่ใช่เวลาที่ห้องยากดส่งกลับ
 * ตัวตั้งกับตัวหารจึงเป็นใบชุดเดียวกัน อัตราส่งกลับไม่เกิน 100% และยอดตรงกับหน้าภาพรวม
 *
 * ส่งเป็นจำนวนต่อช่อง (ทั้งใบที่ส่งกลับและไม่ส่งกลับ) หน้าจอรวมเองได้ทุกมุม เพราะเป็นยอดนับล้วน ไม่มีมัธยฐาน
 * ไม่มีรายใบ ข้อความเหตุผล หรือข้อมูลผู้ป่วย
 */
export const getRxRejects = async ({ query, user, set }: Context & { user?: unknown }) => {
    const actor = await resolveActor(user);
    if (!actor) { set.status = 401; return { success: false, message: 'ไม่พบข้อมูลผู้ใช้' }; }

    const scope = rxScope(query);
    if ('error' in scope) { set.status = 400; return { success: false, message: scope.error }; }
    const { from, to, base } = scope;

    const { holidays, holidaysReady } = await loadHolidays(from, to);
    const x = slotted(base, holidays);

    try {
        const [cells, daily, categories] = await Promise.all([
            nurse`
                WITH ${x}
                SELECT ward, MAX(ward_name) AS ward_name, off, hour, priority, COALESCE(tube_feed, false) AS tube
                    ,CASE WHEN rejected_at IS NOT NULL THEN COALESCE(reject_category, 'unspecified') END AS category
                    ,COUNT(*)::int AS n
                FROM x GROUP BY ward, off, hour, priority, 6, 7`,
            nurse`
                WITH ${x}
                SELECT d, off, priority, COALESCE(tube_feed, false) AS tube
                    ,COUNT(*)::int AS orders, COUNT(*) FILTER (WHERE rejected_at IS NOT NULL)::int AS rejected
                FROM x GROUP BY d, off, priority, 4 ORDER BY d`,
            nurse`SELECT code, label FROM rx_reject_categories ORDER BY sort_order, label`,
        ]);

        /* ชื่อหอและชื่อกลุ่มส่งครั้งเดียว ไม่ซ้ำทุกช่อง */
        const wards = new Map(cells.map(r => [int(r.ward), sanitizeHTML(String(r.ward_name ?? `หอ ${r.ward}`))]));
        const used = new Set(cells.filter(r => r.category).map(r => String(r.category)));
        const labels = new Map(categories.map(r => [String(r.code), sanitizeHTML(String(r.label))]));
        const order = [...labels.keys(), ...[...used].filter(c => !labels.has(c))].filter(c => used.has(c));

        return {
            success: true,
            data: {
                range: { from, to },
                holidays, holidays_ready: holidaysReady,
                wards: [...wards].map(([ward, ward_name]) => ({ ward, ward_name })),
                /* unspecified = ใบที่ส่งกลับก่อนมีกลุ่มเหตุผล */
                categories: order.map(code => ({ code, label: labels.get(code) ?? (code === 'unspecified' ? 'ไม่ระบุกลุ่ม (ใบก่อนมีกลุ่ม)' : code) })),
                cells: cells.map(r => ({
                    ward: int(r.ward), off: r.off === true, hour: int(r.hour), priority: String(r.priority), tube: r.tube === true,
                    category: r.category ? String(r.category) : null, n: int(r.n),
                })),
                daily: daily.map(r => ({
                    date: String(r.d), off: r.off === true, priority: String(r.priority), tube: r.tube === true,
                    orders: int(r.orders), rejected: int(r.rejected),
                })),
            },
        };
    } catch (error) {
        console.error('Rx rejects error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
