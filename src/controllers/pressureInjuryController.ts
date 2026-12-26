import { nurse } from '../db';

/**
 * POST /nursing-records/pressure-injury — Dashboard แผลกดทับ (Braden Scale) วิเคราะห์เชิงลึก
 *
 * อ่านอย่างเดียว ใช้ข้อมูลที่บันทึกในระบบนี้ (ฐาน nurse) ไม่ถาม HIS และไม่เพิ่มขั้นตอนบันทึก
 * ประชากรและเกณฑ์เดียวกับ Dashboard คุณภาพ (qualityDashboardController) ตัวเลขจึงตรงกันสองหน้า
 *
 * ประชากร = การอยู่หอแต่ละครั้ง (admission_list) ที่ทับช่วงวันที่ · บันทึก Braden ผูกกับการอยู่หอตามเวลา
 *   (AN เดียวกัน และเวลาประเมินอยู่ระหว่างรับเข้าหอ–ออกจากหอ) ไม่ใช้ ward_code ของบันทึก
 *
 * แผลกดทับ "เกิดในโรงพยาบาล" (HAPI) แยกจาก "มีมาก่อนรับ" (POA) จากช่อง "พบแผลกดทับ" ในแบบ Braden เอง:
 *   ครั้งแรกที่พบแผลของ AN นั้น ภายใน 24 ชม. หลังรับเข้าโรงพยาบาล = POA · หลังจากนั้น = HAPI
 *   baseline = มีการประเมินที่ "ไม่พบแผล" ก่อนครั้งแรกที่พบ — HAPI ที่ไม่มี baseline แยกนับไว้ (อาจเป็นแผลเดิมที่ประเมินช้า)
 * แผลลุกลาม = Stage ที่แย่ที่สุดในการอยู่หอ แย่กว่า Stage ตอนพบครั้งแรก
 */

type SetLike = { status?: number | string };
type Row = Record<string, unknown>;

const MAX_RANGE_DAYS = 366;
/** ตรงกับ Dashboard คุณภาพ */
const FIRST_ASSESS_HOURS = 24;
/** Braden: ≤ 9 เสี่ยงสูงมาก · ≤ 12 สูง · ≤ 14 ปานกลาง · ≤ 18 เล็กน้อย · ≥ 19 ไม่เสี่ยง */
const BRADEN_VERY_HIGH = 9, BRADEN_HIGH = 12, BRADEN_MODERATE = 14, BRADEN_RISK = 18;
/** แผลที่พบภายในกี่ชั่วโมงหลังรับเข้าโรงพยาบาล นับว่ามีมาก่อนรับ (POA) */
const POA_HOURS = 24;
/**
 * ระดับ Alert ตามแบบฟอร์ม PI ของโรงพยาบาล (ตรงกับ bradenAlert ใน scoredAssessmentController / bradenData.ts หน้าเว็บ)
 * แดง ≤ 9 หรือแผล Stage 2–4/U/DTPI · ส้ม 10–12 หรือแผล Stage 1 · เหลือง 13–14 · ฟ้า 15–18 · เขียว ≥ 19
 * ประเมินซ้ำตามรอบ: แดงทุก 1 วัน · ส้ม 3 · เหลือง 5 · ฟ้า 7 · เขียวไม่ต้องติดตามประจำ
 */
const ALERTS = ['RED', 'ORANGE', 'YELLOW', 'BLUE', 'GREEN'] as const;
type Alert = (typeof ALERTS)[number];
const ALERT_DAYS: Record<Alert, number | null> = { RED: 1, ORANGE: 3, YELLOW: 5, BLUE: 7, GREEN: null };
export const ALERT_SQL = nurse`CASE
    WHEN r.details->>'alert_level' IN ('RED', 'ORANGE', 'YELLOW', 'BLUE', 'GREEN') THEN r.details->>'alert_level'
    WHEN r.total_score <= 9 OR (r.details->>'pi_found' = 'true' AND COALESCE(r.details->>'pi_stage', '') NOT IN ('', '1')) THEN 'RED'
    WHEN r.total_score <= 12 OR (r.details->>'pi_found' = 'true' AND r.details->>'pi_stage' = '1') THEN 'ORANGE'
    WHEN r.total_score <= 14 THEN 'YELLOW' WHEN r.total_score <= 18 THEN 'BLUE' ELSE 'GREEN' END`;
const ALERT_RANK = nurse`CASE alert WHEN 'RED' THEN 1 WHEN 'ORANGE' THEN 2 WHEN 'YELLOW' THEN 3 WHEN 'BLUE' THEN 4 ELSE 5 END`;
const ALERT_DAYS_SQL = nurse`CASE alert WHEN 'RED' THEN 1 WHEN 'ORANGE' THEN 3 WHEN 'YELLOW' THEN 5 WHEN 'BLUE' THEN 7 END`;
const alertOfRank = (n: unknown) => ALERTS[Math.min(5, Math.max(1, int(n))) - 1];

const SUBSCALES = ['sensory_perception', 'moisture', 'activity', 'mobility', 'nutrition', 'friction_shear'] as const;
/** คะแนนรายด้านที่นับว่า "มีปัญหา" — 4 ด้านแรกเต็ม 4 (≤ 2 = มีปัญหา) · แรงเสียดทานเต็ม 3 (1 = มีปัญหา) */
const DEFICIT: Record<(typeof SUBSCALES)[number], number> = {
    sensory_perception: 2, moisture: 2, activity: 2, mobility: 2, nutrition: 2, friction_shear: 1,
};
const STAGES = ['1', '2', '3', '4', 'U', 'D'] as const;
/** ลำดับความรุนแรงใช้หา "แย่ที่สุด" และการลุกลาม */
const STAGE_RANK = nurse`CASE stage WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN 'D' THEN 3 WHEN 'U' THEN 4 WHEN '3' THEN 5 WHEN '4' THEN 6 END`;
const RANK_STAGE: Record<number, string> = { 1: '1', 2: '2', 3: 'D', 4: 'U', 5: '3', 6: '4' };

const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const int = (v: unknown) => Number(v ?? 0);
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const rate = (done: number, due: number) => ({ done, due, pct: pct(done, due) });
const median = (xs: number[]) => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
    return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10;
};
const emptyAlerts = () => Object.fromEntries(ALERTS.map(l => [l, 0])) as Record<Alert, number>;

/** ชุดตัวเลขเดียวกันทั้งภาพรวม รายหอ และรายประเภทผู้ป่วย */
interface Tally {
    stays: number; patients: number; patient_days: number; assessed: number; assessments: number;
    alerts: Record<Alert, number>; at_risk: number; high: number; very_high: number;
    first24: { done: number; due: number };
    reassess: { done: number; due: number }; intervention: { done: number; due: number };
    hapi: number; poa: number; pi_patients: number;
}
const newTally = (): Tally => ({
    stays: 0, patients: 0, patient_days: 0, assessed: 0, assessments: 0, alerts: emptyAlerts(), at_risk: 0, high: 0, very_high: 0,
    first24: { done: 0, due: 0 }, reassess: { done: 0, due: 0 }, intervention: { done: 0, due: 0 },
    hapi: 0, poa: 0, pi_patients: 0,
});
const present = (t: Tally & { _ans?: Set<string>; _assessed?: Set<string> }) => {
    const { _ans, _assessed, ...rest } = t;
    void _ans; void _assessed;
    return {
        ...rest,
        patient_days: Math.round(t.patient_days * 10) / 10,
        coverage: pct(t.assessed, t.patients),
        at_risk_rate: pct(t.at_risk, t.assessed),
        high_rate: pct(t.high, t.assessed),
        first24: rate(t.first24.done, t.first24.due),
        reassess: rate(t.reassess.done, t.reassess.due),
        intervention: rate(t.intervention.done, t.intervention.due),
        hapi_per_1000: t.patient_days > 0 ? Math.round((t.hapi / t.patient_days) * 10000) / 10 : null,
        hapi_rate: pct(t.hapi, t.assessed),
    };
};

export const getPressureInjuryDashboard = async (
    { body, set }: { body: { date_from: string; date_to: string; wards?: string[] }; set: SetLike },
) => {
    const { date_from, date_to } = body ?? ({} as { date_from: string; date_to: string });
    if (!isDay(date_from) || !isDay(date_to) || date_from > date_to) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุช่วงวันที่ (YYYY-MM-DD) ให้ถูกต้อง' };
    }
    const days = (Date.parse(date_to) - Date.parse(date_from)) / 86_400_000 + 1;
    if (days > MAX_RANGE_DAYS) {
        set.status = 400;
        return { success: false, message: `เลือกช่วงได้ไม่เกิน ${MAX_RANGE_DAYS} วัน` };
    }
    /* ช่วงสั้นดูรายวัน · ไม่เกิน ~4 เดือนดูรายสัปดาห์ · ยาวกว่านั้นรายเดือน */
    const gran = days <= 31 ? 'day' : days <= 120 ? 'week' : 'month';
    const wards = (body.wards ?? []).map(String).filter(Boolean).slice(0, 100);
    const from = `${date_from} 00:00:00`;
    const to = `${date_to} 23:59:59`;
    const wardIs = (col: string) => (wards.length ? nurse`${nurse(col)} IN ${nurse(wards)}` : nurse`TRUE`);

    try {
        const base = nurse`
            adm AS (
                SELECT al.admission_list_id AS id, al.an, al.ward, al.bedno,
                       al.reg_datetime AS reg, al.discharge_datetime AS dch,
                       GREATEST(al.reg_datetime, ${from}::text::timestamp) AS s,
                       LEAST(COALESCE(al.discharge_datetime, LOCALTIMESTAMP), ${to}::text::timestamp, LOCALTIMESTAMP) AS e
                FROM admission_list al
                WHERE al.reg_datetime <= ${to}::text::timestamp
                  AND (al.discharge_datetime IS NULL OR al.discharge_datetime >= ${from}::text::timestamp)
                  AND ${wardIs('al.ward')}
            ),
            hosp AS (
                SELECT an, MIN(reg_datetime) AS adm_at FROM admission_list WHERE an IN (SELECT an FROM adm) GROUP BY an
            ),
            br AS (
                SELECT r.an, r.record_datetime AS at, r.total_score::int AS score, r.items, ${ALERT_SQL} AS alert,
                       COALESCE(TRIM(r.interventions), '') <> '' AS has_iv,
                       COALESCE(r.details->>'pi_found', '') = 'true' AS found,
                       NULLIF(r.details->>'pi_stage', '') AS stage,
                       NULLIF(TRIM(r.details->>'pi_location'), '') AS loc,
                       NULLIF(r.details->>'patient_type', '') AS ptype
                FROM nursing_assessments r
                WHERE r.assessment_type = 'braden' AND r.is_deleted IS NOT TRUE AND r.total_score IS NOT NULL
                  AND r.an IN (SELECT an FROM adm)
            ),
            pi AS (
                SELECT f.an, f.at AS first_at, f.stage AS first_stage, f.loc AS first_loc, h.adm_at,
                       f.at > h.adm_at + ${POA_HOURS} * INTERVAL '1 hour' AS hapi,
                       EXISTS (SELECT 1 FROM br b WHERE b.an = f.an AND NOT b.found AND b.at < f.at) AS baseline,
                       (SELECT b.score FROM br b WHERE b.an = f.an AND b.at < f.at ORDER BY b.at DESC LIMIT 1) AS score_before
                FROM (SELECT DISTINCT ON (an) an, at, stage, loc FROM br WHERE found ORDER BY an, at) f
                JOIN hosp h ON h.an = f.an
            )`;

        /* หนึ่งแถวต่อการอยู่หอ — รวมเป็นภาพรวม/รายหอ/รายประเภทใน TS */
        const stays = await nurse`
            WITH ${base}
            SELECT a.id, a.an, a.ward, COALESCE(w.ward_name, a.ward) AS ward_name, a.bedno,
                   TO_CHAR(a.reg, 'YYYY-MM-DD HH24:MI') AS reg, (a.dch IS NULL) AS admitted,
                   EXTRACT(EPOCH FROM GREATEST(a.e - a.s, INTERVAL '0')) / 86400.0 AS pdays,
                   (a.reg >= ${from}::text::timestamp AND a.reg + ${FIRST_ASSESS_HOURS} * INTERVAL '1 hour' <= LOCALTIMESTAMP) AS arrived,
                   EXISTS (SELECT 1 FROM br b WHERE b.an = a.an AND b.at BETWEEN a.reg AND a.reg + ${FIRST_ASSESS_HOURS} * INTERVAL '1 hour') AS braden24,
                   st.n, st.worst, st.first_score, st.last_score, TO_CHAR(st.last_at, 'YYYY-MM-DD HH24:MI') AS last_at,
                   EXTRACT(EPOCH FROM (LOCALTIMESTAMP - st.last_at)) / 3600.0 AS hours_since, st.last_iv,
                   st.ptype, st.worst_items, st.found_any, st.max_rank, st.locs, st.worst_alert, st.last_alert,
                   st.risk_recs, st.risk_iv, rs.due AS high_due, rs.done AS high_done,
                   pi.hapi, pi.baseline, pi.score_before, pi.first_stage, pi.first_loc,
                   TO_CHAR(pi.first_at, 'YYYY-MM-DD HH24:MI') AS first_at,
                   EXTRACT(EPOCH FROM (pi.first_at - pi.adm_at)) / 86400.0 AS days_to_pi,
                   (pi.first_at BETWEEN a.s AND a.e) AS pi_here
            FROM adm a
            LEFT JOIN ward w ON w.his_code = a.ward
            LEFT JOIN pi ON pi.an = a.an
            LEFT JOIN LATERAL (
                SELECT COUNT(*)::int AS n, MIN(b.score) AS worst,
                       (ARRAY_AGG(b.score ORDER BY b.at))[1] AS first_score,
                       (ARRAY_AGG(b.score ORDER BY b.at DESC))[1] AS last_score,
                       MAX(b.at) AS last_at,
                       MIN(${ALERT_RANK}) AS worst_alert,
                       (ARRAY_AGG(${ALERT_RANK} ORDER BY b.at DESC))[1] AS last_alert,
                       (ARRAY_AGG(b.has_iv ORDER BY b.at DESC))[1] AS last_iv,
                       (ARRAY_AGG(b.ptype ORDER BY b.at DESC) FILTER (WHERE b.ptype IS NOT NULL))[1] AS ptype,
                       (ARRAY_AGG(b.items ORDER BY b.score, b.at DESC))[1] AS worst_items,
                       BOOL_OR(b.found) AS found_any,
                       MAX(${STAGE_RANK}) FILTER (WHERE b.found) AS max_rank,
                       ARRAY_AGG(DISTINCT b.loc) FILTER (WHERE b.found AND b.loc IS NOT NULL) AS locs,
                       COUNT(*) FILTER (WHERE b.score <= ${BRADEN_RISK})::int AS risk_recs,
                       COUNT(*) FILTER (WHERE b.score <= ${BRADEN_RISK} AND b.has_iv)::int AS risk_iv
                FROM br b WHERE b.an = a.an AND b.at BETWEEN a.s AND a.e
            ) st ON TRUE
            LEFT JOIN LATERAL (
                /*
                  ประเมินซ้ำตามรอบของระดับ Alert — นับทีละครั้งที่ประเมิน: ภายในรอบมีการประเมินครั้งถัดไปไหม
                  ไม่นับครั้งที่ยังไม่ครบรอบ และครั้งที่ผู้ป่วยออกจากหอก่อนครบรอบ · ระดับเขียวไม่มีรอบ
                */
                SELECT COUNT(*)::int AS due,
                       COUNT(*) FILTER (WHERE EXISTS (
                           SELECT 1 FROM br b2 WHERE b2.an = x.an AND b2.at > x.at AND b2.at <= x.at + x.days * INTERVAL '1 day'))::int AS done
                FROM (SELECT b.an, b.at, ${ALERT_DAYS_SQL} AS days FROM br b WHERE b.an = a.an AND b.at BETWEEN a.s AND a.e) x
                WHERE x.days IS NOT NULL
                  AND x.at + x.days * INTERVAL '1 day' <= LOCALTIMESTAMP
                  AND (a.dch IS NULL OR a.dch >= x.at + x.days * INTERVAL '1 day')
            ) rs ON TRUE`;

        /* แนวโน้ม: ผู้ป่วยต่อช่วงเวลา แยกตามระดับที่แย่ที่สุดในช่วงนั้น */
        const trendRows = await nurse`
            WITH ${base},
            rec AS (SELECT b.an, b.at, b.score, b.alert FROM adm a JOIN br b ON b.an = a.an AND b.at BETWEEN a.s AND a.e),
            bk AS (SELECT date_trunc(${gran}, at) AS t, an, MIN(score) AS worst, MIN(${ALERT_RANK}) AS ar FROM rec GROUP BY 1, 2)
            SELECT TO_CHAR(t, 'YYYY-MM-DD') AS t, COUNT(*)::int AS patients,
                   COUNT(*) FILTER (WHERE ar = 1)::int AS "RED", COUNT(*) FILTER (WHERE ar = 2)::int AS "ORANGE",
                   COUNT(*) FILTER (WHERE ar = 3)::int AS "YELLOW", COUNT(*) FILTER (WHERE ar = 4)::int AS "BLUE",
                   COUNT(*) FILTER (WHERE ar = 5)::int AS "GREEN",
                   COUNT(*) FILTER (WHERE worst <= ${BRADEN_RISK})::int AS at_risk,
                   ROUND(AVG(worst)::numeric, 1)::float AS mean_worst
            FROM bk GROUP BY t ORDER BY t`;

        // ───────────── รวมใน TS ─────────────
        type T = Tally & { _ans: Set<string>; _assessed: Set<string> };
        const mk = (): T => ({ ...newTally(), _ans: new Set(), _assessed: new Set() });
        const total = mk();
        const byWard = new Map<string, T & { ward_code: string; ward_name: string }>();
        const byType = new Map<string, T>();
        const counted = new Set<string>();   // AN ที่นับแผลแล้ว (ย้ายหอ = หลายแถว แต่แผลเดียว)
        const sub = { all: { n: 0, sum: {} as Record<string, number>, def: {} as Record<string, number> }, risk: { n: 0, sum: {} as Record<string, number>, def: {} as Record<string, number> } };
        const traj = { improved: 0, stable: 0, worsened: 0 };
        const stageDist: Record<string, { hapi: number; poa: number }> = Object.fromEntries(STAGES.map(s => [s, { hapi: 0, poa: 0 }]));
        const locs = new Map<string, { label: string; n: number; hapi: number }>();
        const daysToHapi: number[] = [];
        const piList: Row[] = [];
        const watch: Row[] = [];
        let hapiNoBaseline = 0, progressed = 0;

        const add = (t: T, s: Row, worst: number | null) => {
            t.stays += 1; t._ans.add(String(s.an)); t.patient_days += Number(s.pdays ?? 0);
            if (s.arrived) { t.first24.due += 1; if (s.braden24) t.first24.done += 1; }
            t.reassess.due += int(s.high_due); t.reassess.done += int(s.high_done);
            t.intervention.due += int(s.risk_recs); t.intervention.done += int(s.risk_iv);
            t.assessments += int(s.n);
            if (worst !== null && !t._assessed.has(String(s.an))) {
                t._assessed.add(String(s.an));
                t.alerts[alertOfRank(s.worst_alert)] += 1;
                if (worst <= BRADEN_RISK) t.at_risk += 1;
                if (worst <= BRADEN_HIGH) t.high += 1;
                if (worst <= BRADEN_VERY_HIGH) t.very_high += 1;
            }
            if (s.found_any) t.pi_patients += 1;
            if (s.pi_here) { if (s.hapi) t.hapi += 1; else t.poa += 1; }
        };

        for (const s of stays as Row[]) {
            const worst = s.worst === null || s.worst === undefined ? null : Number(s.worst);
            const wk = String(s.ward);
            if (!byWard.has(wk)) byWard.set(wk, { ...mk(), ward_code: wk, ward_name: String(s.ward_name ?? wk) });
            add(total, s, worst);
            add(byWard.get(wk)!, s, worst);
            if (worst !== null) {
                const tk = s.ptype ? String(s.ptype) : 'ไม่ระบุ';
                if (!byType.has(tk)) byType.set(tk, mk());
                add(byType.get(tk)!, s, worst);

                /* คะแนนรายด้านของครั้งที่แย่ที่สุด */
                const items = (s.worst_items ?? {}) as Record<string, unknown>;
                const groups = worst <= BRADEN_RISK ? [sub.all, sub.risk] : [sub.all];
                for (const g of groups) {
                    g.n += 1;
                    for (const k of SUBSCALES) {
                        const v = Number(items[k] ?? 0);
                        g.sum[k] = (g.sum[k] ?? 0) + v;
                        if (v > 0 && v <= DEFICIT[k]) g.def[k] = (g.def[k] ?? 0) + 1;
                    }
                }
                /* คะแนนครั้งแรก → ครั้งล่าสุด (ต้องมี ≥ 2 ครั้ง) · เปลี่ยน ≥ 2 คะแนนจึงนับว่าดีขึ้น/แย่ลง */
                if (int(s.n) >= 2) {
                    const d = int(s.last_score) - int(s.first_score);
                    if (d >= 2) traj.improved += 1; else if (d <= -2) traj.worsened += 1; else traj.stable += 1;
                }
            }

            const an = String(s.an);
            if (s.found_any && !counted.has(an)) {
                counted.add(an);
                const worstStage = s.max_rank ? RANK_STAGE[int(s.max_rank)] : null;
                if (worstStage) stageDist[worstStage][s.hapi ? 'hapi' : 'poa'] += 1;
                for (const l of (s.locs as string[] | null) ?? []) {
                    const key = l.toLowerCase().replace(/\s+/g, ' ');
                    const cur = locs.get(key) ?? { label: l, n: 0, hapi: 0 };
                    cur.n += 1; if (s.hapi) cur.hapi += 1;
                    locs.set(key, cur);
                }
            }
            if (s.pi_here) {
                const firstRank = { '1': 1, '2': 2, D: 3, U: 4, '3': 5, '4': 6 }[String(s.first_stage)] ?? 0;
                const prog = !!s.max_rank && firstRank > 0 && int(s.max_rank) > firstRank;
                if (prog) progressed += 1;
                if (s.hapi) {
                    if (!s.baseline) hapiNoBaseline += 1;
                    if (s.days_to_pi !== null) daysToHapi.push(Number(s.days_to_pi));
                }
                piList.push({
                    an, ward_name: s.ward_name, bedno: s.bedno, reg: s.reg, first_at: s.first_at,
                    days_to_pi: s.days_to_pi === null ? null : Math.round(Number(s.days_to_pi) * 10) / 10,
                    kind: s.hapi ? 'hapi' : 'poa', baseline: !!s.baseline,
                    stage: s.first_stage, worst_stage: s.max_rank ? RANK_STAGE[int(s.max_rank)] : s.first_stage,
                    progressed: prog, location: s.first_loc, score_before: s.score_before === null ? null : int(s.score_before),
                    admitted: !!s.admitted,
                });
            }
            /* เฝ้าระวัง: ยังนอนอยู่ ระดับล่าสุดไม่ใช่เขียว และ (เลยรอบประเมินซ้ำ หรือครั้งล่าสุดเสี่ยงแต่ไม่มีการป้องกัน) */
            if (s.admitted && worst !== null && s.last_alert !== null) {
                const alert = alertOfRank(s.last_alert);
                const days = ALERT_DAYS[alert];
                const overdue = days !== null && Number(s.hours_since ?? 0) > days * 24;
                const noIv = alert !== 'GREEN' && !s.last_iv;
                if (overdue || noIv) {
                    watch.push({
                        an, ward_name: s.ward_name, bedno: s.bedno, last_score: int(s.last_score), last_at: s.last_at, alert,
                        due_days: days, hours_since: Math.round(Number(s.hours_since ?? 0)), overdue, no_intervention: noIv,
                        pi: !!s.found_any, stage: s.max_rank ? RANK_STAGE[int(s.max_rank)] : null,
                    });
                }
            }
        }
        for (const t of [total, ...byWard.values(), ...byType.values()]) {
            t.patients = t._ans.size; t.assessed = t._assessed.size;
        }

        /* แผลใหม่ต่อช่วงเวลา (เวลาที่พบครั้งแรก) — ตัดช่วงแบบเดียวกับ date_trunc ของ Postgres */
        const bucket = (s: string) => {
            const d = new Date(`${s.slice(0, 10)}T00:00:00Z`);
            if (gran === 'month') return s.slice(0, 7) + '-01';
            if (gran === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
            return d.toISOString().slice(0, 10);
        };
        const newPi = new Map<string, { hapi: number; poa: number }>();
        for (const p of piList) {
            const k = bucket(String(p.first_at));
            const cur = newPi.get(k) ?? { hapi: 0, poa: 0 };
            cur[p.kind as 'hapi' | 'poa'] += 1;
            newPi.set(k, cur);
        }
        const trendKeys = [...new Set([...(trendRows as Row[]).map(r => String(r.t)), ...newPi.keys()])].sort();
        const trendMap = new Map((trendRows as Row[]).map(r => [String(r.t), r]));
        const trend = trendKeys.map(k => {
            const r = trendMap.get(k);
            const p = newPi.get(k) ?? { hapi: 0, poa: 0 };
            return {
                t: k, patients: int(r?.patients),
                alerts: Object.fromEntries(ALERTS.map(l => [l, int(r?.[l])])) as Record<Alert, number>,
                at_risk: int(r?.at_risk),
                mean_worst: r?.mean_worst === null || r?.mean_worst === undefined ? null : Number(r.mean_worst),
                hapi: p.hapi, poa: p.poa,
            };
        });

        const subOut = (g: typeof sub.all) => SUBSCALES.map(k => ({
            key: k, mean: g.n ? Math.round(((g.sum[k] ?? 0) / g.n) * 10) / 10 : null,
            deficit: g.def[k] ?? 0, deficit_rate: pct(g.def[k] ?? 0, g.n),
        }));
        const dtp = [...daysToHapi];
        const hist = [
            { key: '1-3', n: dtp.filter(d => d < 4).length },
            { key: '4-7', n: dtp.filter(d => d >= 4 && d < 8).length },
            { key: '8-14', n: dtp.filter(d => d >= 8 && d < 15).length },
            { key: '15+', n: dtp.filter(d => d >= 15).length },
        ];

        return {
            success: true,
            data: {
                rules: {
                    very_high: BRADEN_VERY_HIGH, high: BRADEN_HIGH, moderate: BRADEN_MODERATE, risk: BRADEN_RISK,
                    poa_hours: POA_HOURS, alert_days: ALERT_DAYS, first_assess_hours: FIRST_ASSESS_HOURS,
                    granularity: gran,
                },
                summary: {
                    ...present(total),
                    progressed, hapi_no_baseline: hapiNoBaseline, median_days_to_hapi: median(daysToHapi),
                    trajectory: traj,
                },
                trend,
                subscales: { assessed: sub.all.n, at_risk: sub.risk.n, all: subOut(sub.all), risk: subOut(sub.risk) },
                stages: STAGES.map(s => ({ stage: s, ...stageDist[s] })),
                locations: [...locs.values()].sort((a, b) => b.n - a.n).slice(0, 12),
                days_to_hapi: hist,
                by_ward: [...byWard.values()].map(w => ({ ward_code: w.ward_code, ward_name: w.ward_name, ...present(w) }))
                    .sort((a, b) => a.ward_name.localeCompare(b.ward_name, 'th')),
                by_type: [...byType.entries()].map(([k, t]) => ({ patient_type: k, ...present(t) }))
                    .sort((a, b) => b.assessed - a.assessed),
                pi_list: piList.sort((a, b) => String(b.first_at).localeCompare(String(a.first_at))),
                watch: watch.sort((a, b) => ALERTS.indexOf(a.alert as Alert) - ALERTS.indexOf(b.alert as Alert) || Number(b.hours_since) - Number(a.hours_since)),
            },
        };
    } catch (e) {
        if (['42P01', '42703'].includes(String((e as { code?: string })?.code ?? ''))) {
            set.status = 503;
            return { success: false, message: 'ฐานข้อมูลยังไม่พร้อม (ยังไม่ได้สร้างตารางแบบประเมิน)' };
        }
        console.error('pressure-injury dashboard:', e);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
