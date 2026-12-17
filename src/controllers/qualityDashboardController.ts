import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';

/**
 * POST /nursing-records/quality — ตัวชี้วัดคุณภาพ (HA) และความครบถ้วนของการบันทึก
 *
 * อ่านอย่างเดียว ใช้ข้อมูลที่บันทึกในระบบนี้ (ฐาน nurse) ไม่ถาม HIS และไม่เพิ่มขั้นตอนบันทึก
 *
 * ประชากร = ผู้ป่วยในทะเบียนหอ (admission_list) ที่นอนอยู่ในช่วงวันที่ที่เลือก
 * แต่ละแถวคือการอยู่หอหนึ่งครั้ง ย้ายหอ = แถวใหม่ จึงคิดความครบถ้วนแยกตามหอที่ดูแลจริง
 *
 * ความครบถ้วน คิดจาก "ช่องที่ควรมีบันทึก" ที่ผ่านไปแล้วเท่านั้น
 *   เวรที่ยังไม่จบ หรือวันที่ยังไม่จบ ไม่นับว่าขาด จะได้ไม่เห็นหอแดงทั้งหอตอนกลางเวร
 *   เวรที่ผู้ป่วยอยู่ไม่ถึง MIN_SLOT_HOURS (เช่นรับเข้ามาตอนใกล้เปลี่ยนเวร) ไม่นับเป็นเวรที่ต้องมีบันทึก
 *
 * รอบการประเมินเป็นค่าตั้งต้นที่ยังรอยืนยันจากฝ่ายการพยาบาล ปรับที่ค่าคงที่ด้านล่างที่เดียว
 * แล้วหน้าจอจะแสดงเกณฑ์ที่ใช้จริงจาก rules ที่ส่งกลับไป
 */

type SetLike = { status?: number | string };

const MAX_RANGE_DAYS = 186;
/** ผู้ป่วยต้องอยู่ในเวรอย่างน้อยเท่านี้ จึงนับว่าเวรนั้นต้องมีบันทึก */
const MIN_SLOT_HOURS = 2;
/** ผู้ป่วยต้องอยู่ในวันนั้นอย่างน้อยเท่านี้ จึงนับว่าวันนั้นต้องมีการประเมินรายวัน */
const MIN_DAY_HOURS = 8;
/** บันทึกรับใหม่ / Fall / Braden แรกรับ ต้องทำภายในกี่ชั่วโมงหลังรับเข้าหอ */
const FIRST_ASSESS_HOURS = 24;
/** ใบส่งเวรนับให้เวรไหน: ตั้งแต่กลางเวร ถึง 2 ชม. หลังจบเวร (คนเขียนตอนส่งเวร ซึ่งคร่อมเวลาเปลี่ยนเวร) */
const HANDOVER_FROM_H = 4, HANDOVER_TO_H = 10;
/** Morse Fall Scale ≥ 45 = เสี่ยงสูง (ตรงกับ fallRiskController) */
const FALL_HIGH = 45;
/** Braden ≤ 18 = มีความเสี่ยงแผลกดทับ · ≤ 12 = เสี่ยงสูง */
const BRADEN_RISK = 18, BRADEN_HIGH = 12;
/** ปวดระดับรุนแรง ต้องประเมินซ้ำ */
const PAIN_SEVERE = 7;
/** NEWS2 ตั้งแต่นี้ต้องมีการตอบสนอง (ตาม RRT หรือบันทึกเหตุผลที่ไม่ตาม) */
const NEWS2_TRIGGER = 5;
/** GCS ≤ 8 = รุนแรง */
const GCS_SEVERE = 8;
const PRESSURE_WOUND = '(กดทับ|pressure)';

const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const int = (v: unknown) => Number(v ?? 0);
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const r1 = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);
const rate = (done: number, due: number) => ({ done, due, pct: pct(done, due) });

export const getQualityDashboard = async (
    { body, set }: { body: { date_from: string; date_to: string; wards?: string[] }; set: SetLike },
) => {
    const { date_from, date_to } = body ?? ({} as any);
    if (!isDay(date_from) || !isDay(date_to) || date_from > date_to) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุช่วงวันที่ (YYYY-MM-DD) ให้ถูกต้อง' };
    }
    const days = (Date.parse(date_to) - Date.parse(date_from)) / 86_400_000 + 1;
    if (days > MAX_RANGE_DAYS) {
        set.status = 400;
        return { success: false, message: `เลือกช่วงได้ไม่เกิน ${MAX_RANGE_DAYS} วัน` };
    }
    const wards = (body.wards ?? []).map(String).filter(Boolean).slice(0, 100);
    const from = `${date_from} 00:00:00`;
    const to = `${date_to} 23:59:59`;
    const wardIs = (col: string) => (wards.length ? nurse`${nurse(col)} IN ${nurse(wards)}` : nurse`TRUE`);
    /* เงื่อนไขร่วมของตารางบันทึก: ไม่ถูกลบ อยู่ในช่วง และอยู่ในหอที่เลือก */
    const scope = (alias: string) => nurse`
        ${nurse(alias + '.is_deleted')} IS NOT TRUE
        AND ${nurse(alias + '.record_datetime')} BETWEEN ${from}::text::timestamp AND ${to}::text::timestamp
        AND ${wardIs(alias + '.ward_code')}`;

    try {
        /*
          ทุกช่องที่ควรมีบันทึก คิดในคิวรีเดียว แล้วรวมได้ทั้งรายหอและรายผู้ป่วย
          adm  = การอยู่หอแต่ละครั้งที่ทับช่วงที่เลือก ตัดหัวท้ายให้อยู่ในช่วงและไม่เกินตอนนี้
          slot = เวร 8 ชม. (00/08/16) ที่จบแล้ว · day = วันที่จบแล้ว
        */
        const base = nurse`
            adm AS (
                SELECT al.admission_list_id AS id, al.an, al.ward, al.bedno, al.admission_type_id,
                       al.reg_datetime AS reg, al.discharge_datetime AS dch, al.move_to_ward,
                       GREATEST(al.reg_datetime, ${from}::text::timestamp) AS s,
                       LEAST(COALESCE(al.discharge_datetime, LOCALTIMESTAMP), ${to}::text::timestamp, LOCALTIMESTAMP) AS e
                FROM admission_list al
                WHERE al.reg_datetime <= ${to}::text::timestamp
                  AND (al.discharge_datetime IS NULL OR al.discharge_datetime >= ${from}::text::timestamp)
                  AND ${wardIs('al.ward')}
            ),
            slot AS (
                SELECT a.id, a.an, g AS t0,
                       EXISTS (SELECT 1 FROM nursing_vital_records v
                               WHERE v.an = a.an AND v.is_deleted IS NOT TRUE
                                 AND v.record_datetime >= g AND v.record_datetime < g + INTERVAL '8 hour') AS has_vital,
                       EXISTS (SELECT 1 FROM nursing_record_forms f
                               WHERE f.an = a.an AND f.form_type = 'handover' AND f.is_deleted IS NOT TRUE
                                 AND f.record_datetime >= g + ${HANDOVER_FROM_H} * INTERVAL '1 hour'
                                 AND f.record_datetime <  g + ${HANDOVER_TO_H} * INTERVAL '1 hour') AS has_handover
                FROM adm a
                CROSS JOIN LATERAL generate_series(date_trunc('day', a.s), a.e, INTERVAL '8 hour') g
                WHERE g + INTERVAL '8 hour' <= LOCALTIMESTAMP
                  AND LEAST(g + INTERVAL '8 hour', a.e) - GREATEST(g, a.s) >= ${MIN_SLOT_HOURS} * INTERVAL '1 hour'
            ),
            day AS (
                SELECT a.id, a.an, d::date AS d,
                       EXISTS (SELECT 1 FROM nursing_fall_risk_records r
                               WHERE r.an = a.an AND r.is_deleted IS NOT TRUE AND r.record_datetime::date = d::date) AS has_fall,
                       EXISTS (SELECT 1 FROM nursing_assessments r
                               WHERE r.an = a.an AND r.assessment_type = 'braden' AND r.is_deleted IS NOT TRUE
                                 AND r.record_datetime::date = d::date) AS has_braden
                FROM adm a
                CROSS JOIN LATERAL generate_series(date_trunc('day', a.s), a.e, INTERVAL '1 day') d
                WHERE d + INTERVAL '1 day' <= LOCALTIMESTAMP
                  AND LEAST(d + INTERVAL '1 day', a.e) - GREATEST(d, a.s) >= ${MIN_DAY_HOURS} * INTERVAL '1 hour'
            ),
            adm_f AS (
                SELECT a.*,
                       EXTRACT(EPOCH FROM GREATEST(a.e - a.s, INTERVAL '0')) / 86400.0 AS pdays,
                       (a.reg >= ${from}::text::timestamp AND a.reg + ${FIRST_ASSESS_HOURS} * INTERVAL '1 hour' <= LOCALTIMESTAMP) AS arrived,
                       EXISTS (SELECT 1 FROM nursing_admit_records r WHERE r.an = a.an AND r.is_deleted IS NOT TRUE
                               AND r.record_datetime <= a.reg + ${FIRST_ASSESS_HOURS} * INTERVAL '1 hour') AS admit24,
                       EXISTS (SELECT 1 FROM nursing_fall_risk_records r WHERE r.an = a.an AND r.is_deleted IS NOT TRUE
                               AND r.record_datetime BETWEEN a.reg AND a.reg + ${FIRST_ASSESS_HOURS} * INTERVAL '1 hour') AS fall24,
                       EXISTS (SELECT 1 FROM nursing_assessments r WHERE r.an = a.an AND r.assessment_type = 'braden' AND r.is_deleted IS NOT TRUE
                               AND r.record_datetime BETWEEN a.reg AND a.reg + ${FIRST_ASSESS_HOURS} * INTERVAL '1 hour') AS braden24,
                       EXISTS (SELECT 1 FROM nursing_care_plans c WHERE c.an = a.an AND c.is_deleted IS NOT TRUE) AS has_plan,
                       (a.dch BETWEEN ${from}::text::timestamp AND ${to}::text::timestamp AND a.move_to_ward IS NULL) AS discharged,
                       EXISTS (SELECT 1 FROM nursing_record_forms f WHERE f.an = a.an AND f.form_type = 'discharge' AND f.is_deleted IS NOT TRUE) AS has_dc_form
                FROM adm a
            )`;

        /* รายหอ: ทุกอย่างเป็น "ทำแล้ว / ที่ควรทำ" */
        const byWard = await nurse`
            WITH ${base},
            s AS (SELECT id, COUNT(*)::int due, COUNT(*) FILTER (WHERE has_vital)::int vital, COUNT(*) FILTER (WHERE has_handover)::int handover FROM slot GROUP BY id),
            d AS (SELECT id, COUNT(*)::int due, COUNT(*) FILTER (WHERE has_fall)::int fall, COUNT(*) FILTER (WHERE has_braden)::int braden FROM day GROUP BY id)
            SELECT a.ward AS ward_code, COALESCE(w.ward_name, a.ward) AS ward_name,
                   COUNT(*)::int AS stays, COUNT(DISTINCT a.an)::int AS patients, SUM(a.pdays)::float AS patient_days,
                   COALESCE(SUM(s.due), 0)::int AS shift_due, COALESCE(SUM(s.vital), 0)::int AS vital_done, COALESCE(SUM(s.handover), 0)::int AS handover_done,
                   COALESCE(SUM(d.due), 0)::int AS day_due, COALESCE(SUM(d.fall), 0)::int AS fall_done, COALESCE(SUM(d.braden), 0)::int AS braden_done,
                   COUNT(*) FILTER (WHERE a.arrived)::int AS arrived,
                   COUNT(*) FILTER (WHERE a.arrived AND a.admission_type_id = 1)::int AS new_admits,
                   COUNT(*) FILTER (WHERE a.arrived AND a.admission_type_id = 1 AND a.admit24)::int AS admit24,
                   COUNT(*) FILTER (WHERE a.arrived AND a.fall24)::int AS fall24,
                   COUNT(*) FILTER (WHERE a.arrived AND a.braden24)::int AS braden24,
                   COUNT(*) FILTER (WHERE a.has_plan)::int AS with_plan,
                   COUNT(*) FILTER (WHERE a.discharged)::int AS discharged,
                   COUNT(*) FILTER (WHERE a.discharged AND a.has_dc_form)::int AS dc_form
            FROM adm_f a
            LEFT JOIN s ON s.id = a.id
            LEFT JOIN d ON d.id = a.id
            LEFT JOIN ward w ON w.his_code = a.ward
            GROUP BY a.ward, w.ward_name
            ORDER BY COALESCE(w.ward_name, a.ward)`;

        /* รายผู้ป่วยที่ยังมีช่องว่าง — แสดง AN/เตียง ไม่แสดงชื่อ เพื่อให้หัวหน้าหอตามแก้ได้ */
        const gaps = await nurse`
            WITH ${base},
            s AS (SELECT id, COUNT(*) FILTER (WHERE NOT has_vital)::int vital, COUNT(*) FILTER (WHERE NOT has_handover)::int handover FROM slot GROUP BY id),
            d AS (SELECT id, COUNT(*) FILTER (WHERE NOT has_fall)::int fall, COUNT(*) FILTER (WHERE NOT has_braden)::int braden FROM day GROUP BY id)
            SELECT a.an, a.bedno, COALESCE(w.ward_name, a.ward) AS ward_name,
                   TO_CHAR(a.reg, 'YYYY-MM-DD HH24:MI') AS reg,
                   COALESCE(s.vital, 0) AS vital, COALESCE(s.handover, 0) AS handover,
                   COALESCE(d.fall, 0) AS fall, COALESCE(d.braden, 0) AS braden,
                   (a.arrived AND a.admission_type_id = 1 AND NOT a.admit24) AS no_admit24,
                   (a.arrived AND NOT a.fall24) AS no_fall24,
                   (a.arrived AND NOT a.braden24) AS no_braden24,
                   (a.arrived AND NOT a.has_plan) AS no_plan,
                   (a.discharged AND NOT a.has_dc_form) AS no_dc_form
            FROM adm_f a
            LEFT JOIN s ON s.id = a.id
            LEFT JOIN d ON d.id = a.id
            LEFT JOIN ward w ON w.his_code = a.ward`;

        // ───────────── ตัวชี้วัดคุณภาพ ─────────────
        const [fall] = await nurse`
            WITH last AS (
                SELECT DISTINCT ON (r.an) r.an, r.total_score, r.interventions
                FROM nursing_fall_risk_records r WHERE ${scope('r')}
                ORDER BY r.an, r.record_datetime DESC
            )
            SELECT COUNT(*)::int AS patients,
                   COUNT(*) FILTER (WHERE total_score >= ${FALL_HIGH})::int AS high,
                   COUNT(*) FILTER (WHERE total_score >= ${FALL_HIGH} AND COALESCE(TRIM(interventions), '') <> '')::int AS high_with_plan
            FROM last`;

        const [braden] = await nurse`
            WITH low AS (
                SELECT r.an, MIN(r.total_score) AS score
                FROM nursing_assessments r WHERE r.assessment_type = 'braden' AND ${scope('r')}
                GROUP BY r.an
            )
            SELECT COUNT(*)::int AS patients,
                   COUNT(*) FILTER (WHERE score <= ${BRADEN_RISK})::int AS at_risk,
                   COUNT(*) FILTER (WHERE score <= ${BRADEN_HIGH})::int AS high
            FROM low`;

        const [wound] = await nurse`
            SELECT COUNT(*)::int AS records, COUNT(DISTINCT r.an)::int AS patients,
                   COUNT(DISTINCT r.an) FILTER (WHERE r.data->>'wound_type' ~* ${PRESSURE_WOUND})::int AS pressure_patients
            FROM nursing_record_forms r WHERE r.form_type = 'wound_care' AND ${scope('r')}`;

        const [pain] = await nurse`
            SELECT COUNT(*)::int AS n,
                   COUNT(*) FILTER (WHERE r.pain_score >= ${PAIN_SEVERE})::int AS severe,
                   COUNT(*) FILTER (WHERE r.pain_score >= ${PAIN_SEVERE} AND r.reassess_score IS NOT NULL)::int AS severe_reassessed
            FROM nursing_pain_records r WHERE ${scope('r')}`;

        /* NEWS2 ถึงเกณฑ์ → มีบันทึก RRT ผูกกับการวัดครั้งนั้น (ตามทีม หรือบันทึกเหตุผลที่ไม่ตาม) */
        const [news] = await nurse`
            SELECT COUNT(*)::int AS triggers,
                   COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM nursing_rrt_calls c WHERE c.vital_id = r.id AND c.is_deleted IS NOT TRUE))::int AS responded
            FROM nursing_vital_records r WHERE r.news2_score >= ${NEWS2_TRIGGER} AND ${scope('r')}`;

        /* is_deleted ของ RRT เป็น NOT NULL — เขียน NOT c.is_deleted ให้ตรงกับ partial index (trigger_at) */
        const rrtScope = nurse`NOT c.is_deleted
            AND c.trigger_at BETWEEN ${from}::text::timestamp AND ${to}::text::timestamp AND ${wardIs('c.ward_code')}`;
        const [rrt] = await nurse`
            SELECT COUNT(*)::int AS n,
                   COUNT(*) FILTER (WHERE c.status = 'called')::int AS called,
                   COUNT(*) FILTER (WHERE c.status = 'not_called')::int AS not_called,
                   COUNT(*) FILTER (WHERE c.sepsis_screen_positive)::int AS sepsis,
                   PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (c.called_at - c.trigger_at)) / 60)
                       FILTER (WHERE c.status = 'called' AND c.called_at >= c.trigger_at) AS median_call_min,
                   PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (c.team_arrived_at - c.called_at)) / 60)
                       FILTER (WHERE c.status = 'called' AND c.team_arrived_at >= c.called_at) AS median_arrive_min
            FROM nursing_rrt_calls c WHERE ${rrtScope}`;
        const rrtOutcomes = await nurse`
            SELECT COALESCE(c.outcome, '-') AS key, COUNT(*)::int AS n
            FROM nursing_rrt_calls c WHERE c.status = 'called' AND ${rrtScope}
            GROUP BY 1 ORDER BY 2 DESC`;

        const [restraint] = await nurse`
            SELECT COUNT(*)::int AS episodes, COUNT(DISTINCT r.an)::int AS patients,
                   COUNT(*) FILTER (WHERE (r.data->>'physician_order')::boolean IS TRUE)::int AS with_order,
                   COUNT(*) FILTER (WHERE (r.data->>'circulation_check')::boolean IS TRUE AND (r.data->>'skin_check')::boolean IS TRUE)::int AS monitored
            FROM nursing_record_forms r WHERE r.form_type = 'restraint' AND ${scope('r')}`;

        const [mental] = await nurse`
            SELECT COUNT(DISTINCT r.an)::int AS patients,
                   COUNT(DISTINCT r.an) FILTER (WHERE r.risk_level IN ('moderate', 'high', 'severe', 'positive'))::int AS positive
            FROM nursing_assessments r WHERE r.assessment_type = 'mental_health' AND ${scope('r')}`;

        const [gcs] = await nurse`
            SELECT COUNT(DISTINCT r.an)::int AS patients,
                   COUNT(DISTINCT r.an) FILTER (WHERE r.total_score <= ${GCS_SEVERE})::int AS severe
            FROM nursing_assessments r WHERE r.assessment_type = 'gcs' AND ${scope('r')}`;

        const [edu] = await nurse`
            SELECT COUNT(*)::int AS records, COUNT(DISTINCT r.an)::int AS patients
            FROM nursing_record_forms r WHERE r.form_type = 'education' AND ${scope('r')}`;

        const [dc] = await nurse`
            SELECT COUNT(*)::int AS n,
                   COUNT(*) FILTER (WHERE (r.data->>'education_completed')::boolean IS TRUE)::int AS educated,
                   COUNT(*) FILTER (WHERE COALESCE(TRIM(r.data->>'warning_signs'), '') <> '')::int AS warning_signs,
                   COUNT(*) FILTER (WHERE COALESCE(TRIM(r.data->>'follow_up_appointment'), '') <> '')::int AS follow_up
            FROM nursing_record_forms r WHERE r.form_type = 'discharge' AND ${scope('r')}`;

        // ───────────── ประกอบผล ─────────────
        const wardRows = byWard.map(w => ({
            ward_code: String(w.ward_code ?? ''),
            ward_name: sanitizeHTML(String(w.ward_name ?? w.ward_code ?? '-')),
            stays: int(w.stays), patients: int(w.patients), patient_days: r1(w.patient_days) ?? 0,
            vital: rate(int(w.vital_done), int(w.shift_due)),
            handover: rate(int(w.handover_done), int(w.shift_due)),
            fall_daily: rate(int(w.fall_done), int(w.day_due)),
            braden_daily: rate(int(w.braden_done), int(w.day_due)),
            admit_24h: rate(int(w.admit24), int(w.new_admits)),
            fall_24h: rate(int(w.fall24), int(w.arrived)),
            braden_24h: rate(int(w.braden24), int(w.arrived)),
            care_plan: rate(int(w.with_plan), int(w.stays)),
            discharge_form: rate(int(w.dc_form), int(w.discharged)),
        }));
        const sum = (k: keyof typeof wardRows[number]) =>
            wardRows.reduce((a, w) => {
                const v = w[k] as { done: number; due: number };
                return { done: a.done + v.done, due: a.due + v.due };
            }, { done: 0, due: 0 });
        const total = (k: keyof typeof wardRows[number]) => { const s = sum(k); return rate(s.done, s.due); };
        const patientDays = wardRows.reduce((a, w) => a + w.patient_days, 0);
        const per1000 = (n: number) => (patientDays > 0 ? Math.round((n / patientDays) * 1000 * 100) / 100 : null);

        const gapRows = gaps
            .map(g => {
                const items: { key: string; n?: number }[] = [];
                if (int(g.vital)) items.push({ key: 'vital', n: int(g.vital) });
                if (int(g.handover)) items.push({ key: 'handover', n: int(g.handover) });
                if (int(g.fall)) items.push({ key: 'fall_daily', n: int(g.fall) });
                if (int(g.braden)) items.push({ key: 'braden_daily', n: int(g.braden) });
                if (g.no_admit24) items.push({ key: 'admit_24h' });
                if (g.no_fall24) items.push({ key: 'fall_24h' });
                if (g.no_braden24) items.push({ key: 'braden_24h' });
                if (g.no_plan) items.push({ key: 'care_plan' });
                if (g.no_dc_form) items.push({ key: 'discharge_form' });
                const weight = items.reduce((a, i) => a + (i.n ?? 1), 0);
                return { an: String(g.an), bedno: g.bedno ? String(g.bedno) : null, ward_name: sanitizeHTML(String(g.ward_name ?? '')), reg: g.reg, items, weight };
            })
            .filter(g => g.items.length > 0)
            .sort((a, b) => b.weight - a.weight)
            .slice(0, 200);

        return {
            success: true,
            data: {
                range: { date_from, date_to, wards },
                rules: {
                    min_slot_hours: MIN_SLOT_HOURS, min_day_hours: MIN_DAY_HOURS, first_assess_hours: FIRST_ASSESS_HOURS,
                    handover_window: [HANDOVER_FROM_H, HANDOVER_TO_H], fall_high: FALL_HIGH,
                    braden_risk: BRADEN_RISK, braden_high: BRADEN_HIGH, pain_severe: PAIN_SEVERE,
                    news2_trigger: NEWS2_TRIGGER, gcs_severe: GCS_SEVERE,
                },
                population: {
                    stays: wardRows.reduce((a, w) => a + w.stays, 0),
                    patients: wardRows.reduce((a, w) => a + w.patients, 0),
                    patient_days: Math.round(patientDays * 10) / 10,
                },
                completeness: {
                    vital: total('vital'), handover: total('handover'),
                    fall_daily: total('fall_daily'), braden_daily: total('braden_daily'),
                    admit_24h: total('admit_24h'), fall_24h: total('fall_24h'), braden_24h: total('braden_24h'),
                    care_plan: total('care_plan'), discharge_form: total('discharge_form'),
                },
                quality: {
                    fall: { patients: int(fall.patients), high: int(fall.high), high_rate: pct(int(fall.high), int(fall.patients)),
                        high_with_plan: rate(int(fall.high_with_plan), int(fall.high)) },
                    braden: { patients: int(braden.patients), at_risk: int(braden.at_risk), high: int(braden.high),
                        at_risk_rate: pct(int(braden.at_risk), int(braden.patients)) },
                    wound: { records: int(wound.records), patients: int(wound.patients), pressure_patients: int(wound.pressure_patients),
                        pressure_per_1000: per1000(int(wound.pressure_patients)) },
                    pain: { n: int(pain.n), severe: int(pain.severe), severe_reassessed: rate(int(pain.severe_reassessed), int(pain.severe)) },
                    news2: { triggers: int(news.triggers), responded: rate(int(news.responded), int(news.triggers)) },
                    rrt: { n: int(rrt.n), called: int(rrt.called), not_called: int(rrt.not_called), sepsis: int(rrt.sepsis),
                        median_call_min: r1(rrt.median_call_min), median_arrive_min: r1(rrt.median_arrive_min),
                        outcomes: rrtOutcomes.map(o => ({ key: sanitizeHTML(String(o.key)), n: int(o.n) })) },
                    restraint: { episodes: int(restraint.episodes), patients: int(restraint.patients),
                        per_1000: per1000(int(restraint.patients)),
                        with_order: rate(int(restraint.with_order), int(restraint.episodes)),
                        monitored: rate(int(restraint.monitored), int(restraint.episodes)) },
                    mental: { patients: int(mental.patients), positive: int(mental.positive) },
                    gcs: { patients: int(gcs.patients), severe: int(gcs.severe) },
                    education: { records: int(edu.records), patients: int(edu.patients) },
                    discharge: { n: int(dc.n), educated: rate(int(dc.educated), int(dc.n)),
                        warning_signs: rate(int(dc.warning_signs), int(dc.n)), follow_up: rate(int(dc.follow_up), int(dc.n)) },
                },
                by_ward: wardRows,
                gaps: gapRows,
            },
        };
    } catch (error) {
        console.error('getQualityDashboard error:', error);
        set.status = 500;
        return { success: false, message: 'คำนวณตัวชี้วัดไม่สำเร็จ' };
    }
};
