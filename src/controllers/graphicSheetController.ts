import type { Context } from 'elysia';
import { nurse } from '../db';
import { pewsColumnsReady } from '../utils/pews';
import { resolveActor } from '../utils/nursingRecord';
import { upsertShiftDailyRecord, softDeleteShiftDailyRecord } from '../utils/shiftDailyRecord';

/**
 * ฟอร์มปรอท (graphic sheet) — ใบสรุปสัญญาณชีพ ความปวด ยา และสารน้ำเข้า-ออก ทีละ 7 วัน
 *
 * ไม่บันทึกสัญญาณชีพซ้ำ ดึงจากบันทึกสัญญาณชีพและ MAR ที่มีอยู่ หน้าฟอร์มปรอทเป็นแค่อีกมุมมองของข้อมูลเดิม
 * ส่วนที่ไม่มีที่อื่นเก็บ (I/O รายเวร, stool/urine, ประเภทผู้ป่วย, Wt/Ht/Diet, วันผ่าตัด) เก็บในสองตารางของฟอร์มนี้
 * ผู้บันทึกมาจาก token เสมอ ไม่รับชื่อจากหน้าจอ
 */

const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const SHIFTS = ['ดึก', 'เช้า', 'บ่าย'];
const PATIENT_TYPES = ['CI', 'SI', 'MI', 'CL'];
/** เวรของฟอร์มปรอท → shift_type_id ของระบบ FTE (admission_change_shift_types: 1 ดึก · 2 เช้า · 3 บ่าย) */
const SHIFT_TYPE_ID: Record<string, number> = { 'ดึก': 1, 'เช้า': 2, 'บ่าย': 3 };
const SHIFT_BY_ID: Record<number, string> = { 1: 'ดึก', 2: 'เช้า', 3: 'บ่าย' };

/**
 * ระดับผู้ป่วยรายเวร (FTE) ของ AN นี้ในสัปดาห์ของใบ
 * อ่านจากตารางเดียวกับหน้าบันทึกประจำวัน ลงหน้าไหนก็เห็นทั้งสองหน้า
 * stays = ช่วงที่ผู้ป่วยลงทะเบียนอยู่ในหอ (admission_list) — นอกช่วงนี้ FTE นับไม่ได้ หน้าจอจึงห้ามลง
 */
const loadFte = async (an: string, from: string) => {
    const stays = await nurse`
        SELECT admission_list_id, ward,
               TO_CHAR(reg_datetime, 'YYYY-MM-DD') AS from_date,
               TO_CHAR(discharge_datetime, 'YYYY-MM-DD') AS to_date
        FROM admission_list WHERE an = ${an}
        ORDER BY reg_datetime`;
    const rows = await nurse`
        SELECT TO_CHAR(r.record_date, 'YYYY-MM-DD') AS record_date, r.shift_type_id,
               r.severity_level_id, r.admission_shift_care_level_id AS care_level_id,
               TO_CHAR(COALESCE(r.updated_at, r.created_at), 'YYYY-MM-DD HH24:MI') AS updated_at
        FROM admission_shift_daily_record r
        JOIN admission_list al ON al.admission_list_id = r.admission_list_id
        WHERE al.an = ${an} AND r.deleted_at IS NULL
          AND r.record_date >= ${from}::date AND r.record_date < ${from}::date + 7`;
    const levels = await nurse`
        SELECT severity_level_id AS id, severity_level_name AS name, acuity_level_name AS acuity, care_hours::float8 AS care_hours
        FROM admission_severity_level ORDER BY severity_level_id`;
    const careLevels = await nurse`
        SELECT admission_shift_care_level_id AS id, name FROM admission_shift_care_levels
        WHERE is_active = 'Y' ORDER BY admission_shift_care_level_id`;
    return {
        stays: stays.map(r => ({ admission_list_id: r.admission_list_id, ward: r.ward, from: r.from_date, to: r.to_date })),
        records: rows.map(r => ({
            record_date: r.record_date, shift: SHIFT_BY_ID[Number(r.shift_type_id)] ?? null,
            /* หน้าบันทึกประจำวันเคยเก็บ 0 เมื่อยังไม่เลือกการดูแล — ถือเป็นยังไม่ได้เลือก */
            severity_level_id: r.severity_level_id || null, care_level_id: r.care_level_id || null,
            updated_at: r.updated_at,
        })).filter(r => r.shift),
        levels, care_levels: careLevels,
    };
};

/** ตารางของฟอร์มยังไม่ถูกสร้าง (ยังไม่รัน SQL) — หน้าจอยังแสดงส่วนสัญญาณชีพได้ แค่บอกว่ายังบันทึกส่วนอื่นไม่ได้ */
const missingTable = (e: unknown) => (e as { code?: string })?.code === '42P01';
/** ยังไม่ได้รัน SQL เพิ่มคอลัมน์ (เช่น คอลัมน์เลือดใน nursing_graphic_shift) */
const missingColumn = (e: unknown) => (e as { code?: string })?.code === '42703';

/** เลือดและส่วนประกอบของเลือด (รหัสตามธนาคารเลือด) */
const BLOOD_PRODUCTS = ['PRC', 'LPRC', 'LDPRC', 'PC', 'LPPC', 'SDP', 'FFP', 'CRYO', 'CRP', 'WB'];

/** ตัวเลขจำนวนเต็มในช่วง หรือ null (ช่องว่าง = ไม่ได้บันทึก ไม่ใช่ 0) */
const intOrNull = (v: unknown, max: number) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n) : NaN;
};
const decOrNull = (v: unknown, max: number) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 10) / 10 : NaN;
};
const textOrNull = (v: unknown, max: number) => {
    const s = String(v ?? '').replace(/[<>]/g, '').trim();
    return s ? s.slice(0, max) : null;
};

export const getGraphicSheet = async ({ params, query, set }: Context) => {
    const an = String((params as { an?: string }).an ?? '').trim();
    const from = (query as { from?: string })?.from;
    if (!an || !isDay(from)) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุ AN และวันเริ่ม (YYYY-MM-DD)' };
    }
    const start = `${from} 00:00:00`;

    try {
        /* PEWS/CRT มีเมื่อรัน sql/2026-12-09_vital_pews.sql แล้ว — ยังไม่รันก็เปิดใบได้ตามเดิม */
        const pews = await pewsColumnsReady();
        /* หนึ่งใบ = 7 วัน · ช่วงเวลาเหตุการณ์ ไม่ใช่เวลาที่กดบันทึก */
        const vitals = await nurse`
            SELECT TO_CHAR(record_datetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS at,
                   vital_t::float8 AS t, vital_p AS p, vital_r AS r, vital_bp_s AS bp_s, vital_bp_d AS bp_d,
                   vital_o2sat AS spo2, o2_therapy, o2_device, o2_flow::float8 AS o2_flow,
                   pain_score, news2_score
                   ${pews ? nurse`, crt_sec::float8 AS crt, pews_resp, pews_cvs, pews_behavior, pews_score` : nurse``}
            FROM nursing_vital_records
            WHERE an = ${an} AND is_deleted IS NOT TRUE
              AND record_datetime >= ${start}::text::timestamp
              AND record_datetime < ${start}::text::timestamp + INTERVAL '7 days'
            ORDER BY record_datetime`;
        const meds = await nurse`
            SELECT TO_CHAR(a.admin_datetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS at,
                   a.medication_name, COALESCE(o.prn, FALSE) AS prn, a.dose_given
            FROM nursing_medication_admins a
            LEFT JOIN nursing_medication_orders o ON o.id = a.order_id
            WHERE a.an = ${an} AND a.is_deleted IS NOT TRUE AND a.status = 'given'
              AND a.admin_datetime >= ${start}::text::timestamp
              AND a.admin_datetime < ${start}::text::timestamp + INTERVAL '7 days'
            ORDER BY a.admin_datetime`;
        /* ยาปฏิชีวนะ (กลุ่ม ANTIBIOTIC ในคำสั่งยา) ให้แพทย์เห็นว่าเริ่มวันไหน ใช้มากี่วันแล้ว
           ไม่จำกัดแค่ 7 วันของใบ เพราะต้องรู้วันเริ่มของ course ที่เริ่มก่อนสัปดาห์นี้ด้วย
           course_start = คำสั่งแรกของยาชื่อเดียวกัน (สั่งต่อ/เปลี่ยนขนาดยังนับวันต่อจากเดิม) */
        const antibiotics = await nurse`
            SELECT o.id, o.medication_name, o.route, o.dose_value::float8 AS dose_value, o.dose_unit, o.frequency_code,
                   TO_CHAR(COALESCE(o.start_datetime, o.start_date::timestamp), 'YYYY-MM-DD"T"HH24:MI:SS') AS start_at,
                   TO_CHAR(MIN(COALESCE(o.start_datetime, o.start_date::timestamp)) OVER (PARTITION BY LOWER(TRIM(o.medication_name))),
                           'YYYY-MM-DD"T"HH24:MI:SS') AS course_start,
                   TO_CHAR(o.end_date, 'YYYY-MM-DD') AS end_date,
                   TO_CHAR(o.discontinued_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS discontinued_at,
                   (SELECT TO_CHAR(MIN(a.admin_datetime), 'YYYY-MM-DD"T"HH24:MI:SS') FROM nursing_medication_admins a
                     WHERE a.order_id = o.id AND a.is_deleted IS NOT TRUE AND a.status = 'given') AS first_given
            FROM nursing_medication_orders o
            WHERE o.an = ${an} AND o.is_deleted IS NOT TRUE AND o.drug_class = 'ANTIBIOTIC'
              AND COALESCE(o.start_datetime, o.start_date::timestamp) < ${start}::text::timestamp + INTERVAL '7 days'
            ORDER BY start_at, o.id`;
        /* ความปวดจากหน้าแบบประเมินความปวด (ลงรายละเอียด) — วาดรวมกับคะแนนจากสัญญาณชีพ */
        const pains = await nurse`
            SELECT TO_CHAR(record_datetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS at,
                   pain_score, reassess_score, location, assessment_tool
            FROM nursing_pain_records
            WHERE an = ${an} AND is_deleted IS NOT TRUE AND pain_score IS NOT NULL
              AND record_datetime >= ${start}::text::timestamp
              AND record_datetime < ${start}::text::timestamp + INTERVAL '7 days'
            ORDER BY record_datetime`;

        /* ความเสี่ยงพลัดตกหกล้ม (Morse) วันละครั้ง — แถวสุดท้ายของใบ · ยังไม่มีตารางก็แสดงใบได้ตามปกติ */
        let falls: Record<string, unknown>[] = [];
        try {
            falls = await nurse`
                SELECT TO_CHAR(record_datetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS at,
                       total_score, risk_level, nurse_name
                FROM nursing_assessments
                WHERE an = ${an} AND assessment_type = 'fall_risk' AND is_deleted IS NOT TRUE
                  AND record_datetime >= ${start}::text::timestamp
                  AND record_datetime < ${start}::text::timestamp + INTERVAL '7 days'
                ORDER BY record_datetime`;
        } catch (e) {
            if (!missingTable(e)) throw e;
        }

        /* Braden (แผลกดทับ) — ประเมินได้หลายครั้งต่อวัน ใบแสดงรายเวร (ครั้งล่าสุดของเวรนั้น) · คะแนนต่ำ = เสี่ยงสูง */
        let bradens: Record<string, unknown>[] = [];
        try {
            bradens = await nurse`
                SELECT TO_CHAR(record_datetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS at,
                       shift, total_score, risk_level, nurse_name
                FROM nursing_assessments
                WHERE an = ${an} AND assessment_type = 'braden' AND is_deleted IS NOT TRUE
                  AND record_datetime >= ${start}::text::timestamp
                  AND record_datetime < ${start}::text::timestamp + INTERVAL '7 days'
                ORDER BY record_datetime`;
        } catch (e) {
            if (!missingTable(e)) throw e;
        }

        /* GCS (ระดับความรู้สึกตัว) ประเมินได้หลายครั้งต่อวัน — ใบแสดงตามช่องเวลาเดียวกับสัญญาณชีพ · รูม่านตาอยู่ใน details */
        let gcs: Record<string, unknown>[] = [];
        try {
            gcs = await nurse`
                SELECT TO_CHAR(record_datetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS at,
                       total_score, risk_level, nurse_name,
                       CASE WHEN items->>'eye_opening' ~ '^[0-9]+$' THEN (items->>'eye_opening')::int END AS e,
                       CASE WHEN items->>'verbal_response' ~ '^[0-9]+$' THEN (items->>'verbal_response')::int END AS v,
                       CASE WHEN items->>'motor_response' ~ '^[0-9]+$' THEN (items->>'motor_response')::int END AS m,
                       details->>'pupil_left' AS pupil_left, details->>'pupil_right' AS pupil_right,
                       details->>'pupil_reaction_left' AS reaction_left, details->>'pupil_reaction_right' AS reaction_right
                FROM nursing_assessments
                WHERE an = ${an} AND assessment_type = 'gcs' AND is_deleted IS NOT TRUE
                  AND record_datetime >= ${start}::text::timestamp
                  AND record_datetime < ${start}::text::timestamp + INTERVAL '7 days'
                ORDER BY record_datetime`;
        } catch (e) {
            if (!missingTable(e)) throw e;
        }

        /*
          การผูกยึด: แต่ละบันทึกมีเวลาเริ่ม/ปลดและสถานะ — ใบแสดงรายเวรว่ายังผูกยึดอยู่ไหม และเวรนั้นมีบันทึกการเฝ้าระวังหรือยัง
          ดึงย้อนหลังก่อนต้นใบ 14 วันด้วย (ผูกยึดที่เริ่มก่อนสัปดาห์นี้แล้วยังไม่ปลด ต้องขึ้นในใบนี้)
          การทำแผล: รายวัน — ตำแหน่ง ชนิด สถานะแผล ปวด และนัดทำแผลครั้งถัดไป
        */
        let restraints: Record<string, unknown>[] = [];
        let wounds: Record<string, unknown>[] = [];
        try {
            restraints = await nurse`
                SELECT TO_CHAR(record_datetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS at, shift, nurse_name,
                       data->>'status' AS status, data->>'start_time' AS start_time, data->>'release_time' AS release_time,
                       data->>'restraint_type' AS restraint_type,
                       (data->>'circulation_check') = 'true' AS circulation_check, (data->>'skin_check') = 'true' AS skin_check
                FROM nursing_record_forms
                WHERE an = ${an} AND form_type = 'restraint' AND is_deleted IS NOT TRUE
                  AND record_datetime >= ${start}::text::timestamp - INTERVAL '14 days'
                  AND record_datetime < ${start}::text::timestamp + INTERVAL '7 days'
                ORDER BY record_datetime`;
            wounds = await nurse`
                SELECT TO_CHAR(record_datetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS at, shift, nurse_name,
                       data->'wound_location' AS wound_location, data->'wound_type' AS wound_type,
                       data->>'wound_status' AS wound_status, CASE WHEN data->>'pain_score' ~ '^[0-9]+([.][0-9]+)?$' THEN (data->>'pain_score')::numeric END AS pain_score,
                       data->>'next_dressing' AS next_dressing
                FROM nursing_record_forms
                WHERE an = ${an} AND form_type = 'wound_care' AND is_deleted IS NOT TRUE
                  AND record_datetime >= ${start}::text::timestamp
                  AND record_datetime < ${start}::text::timestamp + INTERVAL '7 days'
                ORDER BY record_datetime`;
        } catch (e) {
            if (!missingTable(e)) throw e;
        }

        /*
          ค่าจาก central monitor ณ เวลาของช่อง (02, 06, 10, 14, 18, 22) — ใช้วาดช่องที่พยาบาลยังไม่ได้บันทึก
          ไม่บันทึกลงสัญญาณชีพเอง (ต้องมีพยาบาลยืนยัน/ลงนาม) หน้าจอแสดงต่างจากค่าที่บันทึกแล้ว
          ค่าทุกนาที: ใช้นาทีของเวลาช่องพอดี (คลาดได้ ±2 นาที) · BP เครื่องวัดเป็นรอบ ใช้ครั้งล่าสุดก่อนเวลาช่องในช่องเดียวกัน ไม่มีค่อยใช้ครั้งถัดไป
          ยังไม่มีตาราง monitor (ยังไม่ได้ต่อเครื่อง) ก็แสดงใบได้ตามปกติ
        */
        let monitor: Record<string, unknown>[] = [];
        try {
            monitor = await nurse`
                WITH slots AS (
                    SELECT gs AS ts
                    FROM generate_series(${start}::text::timestamp + INTERVAL '2 hours',
                                         ${start}::text::timestamp + INTERVAL '7 days' - INTERVAL '1 minute',
                                         INTERVAL '4 hours') gs
                    WHERE gs <= (now() AT TIME ZONE 'Asia/Bangkok')
                ),
                mine AS (
                    SELECT v.* FROM central_monitor_vital v
                    WHERE v.observed_at >= ${start}::text::timestamp - INTERVAL '5 minutes'
                      AND v.observed_at < ${start}::text::timestamp + INTERVAL '7 days'
                      AND (v.vn = ${an} OR EXISTS (
                            SELECT 1 FROM admission_list al
                            WHERE al.an = ${an} AND al.hn = v.hn
                              AND v.observed_at >= al.reg_datetime
                              AND (al.discharge_datetime IS NULL OR v.observed_at <= al.discharge_datetime)))
                )
                SELECT TO_CHAR(s.ts, 'YYYY-MM-DD"T"HH24:MI:SS') AS at,
                       TO_CHAR(m.observed_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS observed_at,
                       m.temp::float8 AS t, COALESCE(m.pulse, m.hr)::float8 AS p, m.rr::float8 AS r, m.spo2::float8 AS spo2,
                       COALESCE(b.abp_s, b.nbp_s)::float8 AS bp_s, COALESCE(b.abp_d, b.nbp_d)::float8 AS bp_d,
                       TO_CHAR(b.observed_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS bp_at,
                       NULLIF(concat_ws('/', m.ward_code, m.bed), '') AS device
                FROM slots s
                JOIN LATERAL (
                    SELECT * FROM mine
                    WHERE mine.observed_at BETWEEN s.ts - INTERVAL '2 minutes' AND s.ts + INTERVAL '2 minutes'
                    ORDER BY abs(EXTRACT(EPOCH FROM mine.observed_at - s.ts)), mine.observed_at
                    LIMIT 1
                ) m ON TRUE
                LEFT JOIN LATERAL (
                    SELECT observed_at, nbp_s, nbp_d, abp_s, abp_d FROM mine
                    WHERE mine.observed_at >= s.ts - INTERVAL '2 hours' AND mine.observed_at < s.ts + INTERVAL '2 hours'
                      AND (mine.abp_s IS NOT NULL OR mine.nbp_s IS NOT NULL)
                    ORDER BY (mine.observed_at > s.ts), abs(EXTRACT(EPOCH FROM mine.observed_at - s.ts))
                    LIMIT 1
                ) b ON TRUE
                ORDER BY s.ts`;
        } catch (e) {
            if (!missingTable(e)) throw e;
        }

        let shifts: Record<string, unknown>[] = [];
        let daily: Record<string, unknown>[] = [];
        let opDates: string[] = [];
        let storageReady = true;
        let bloodReady = true;
        try {
            const shiftSql = (blood: boolean) => nurse`
                SELECT TO_CHAR(record_date, 'YYYY-MM-DD') AS record_date, shift,
                       oral_ml, parenteral_ml, intake_other1_label, intake_other1_ml, intake_other2_label, intake_other2_ml,
                       urine_ml, drainage_ml, output_other1_label, output_other1_ml, output_other2_label, output_other2_ml,
                       ${blood ? nurse`blood_ml, blood_items, blood_loss_ml,` : nurse``}
                       updated_by_name, TO_CHAR(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
                FROM nursing_graphic_shift
                WHERE an = ${an} AND record_date >= ${from}::date AND record_date < ${from}::date + 7`;
            /* คอลัมน์เลือดมาจาก sql/2026-12-01_graphic_blood.sql — ยังไม่รันก็แสดงใบได้ (ไม่มีข้อมูลเลือด) */
            try {
                shifts = await shiftSql(true);
            } catch (e) {
                if (!missingColumn(e)) throw e;
                bloodReady = false;
                shifts = await shiftSql(false);
            }
            daily = await nurse`
                SELECT TO_CHAR(record_date, 'YYYY-MM-DD') AS record_date, stool_count, urine_count, patient_type,
                       weight_kg::float8 AS weight_kg, height_cm::float8 AS height_cm, diet, is_operation_day, note,
                       updated_by_name, TO_CHAR(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
                FROM nursing_graphic_daily
                WHERE an = ${an} AND record_date >= ${from}::date AND record_date < ${from}::date + 7`;
            /* วันผ่าตัดก่อนหน้าใบนี้ก็ต้องรู้ ไม่งั้นนับ "Day after operation" ของใบที่สองไม่ได้ */
            const ops = await nurse`
                SELECT TO_CHAR(record_date, 'YYYY-MM-DD') AS d FROM nursing_graphic_daily
                WHERE an = ${an} AND is_operation_day AND record_date < ${from}::date + 7
                ORDER BY record_date`;
            opDates = ops.map(r => String(r.d));
        } catch (e) {
            if (!missingTable(e)) throw e;
            storageReady = false;
        }

        /* ระดับผู้ป่วยรายเวร (FTE) — อ่านไม่ได้ก็ยังแสดงใบได้ */
        let fte: Awaited<ReturnType<typeof loadFte>> | null = null;
        try {
            fte = await loadFte(an, from);
        } catch (e) {
            console.error('Graphic sheet FTE load error:', e);
        }

        return {
            success: true,
            data: { from, pews_ready: pews, vitals, meds, antibiotics, pains, falls, bradens, gcs, restraints, wounds, monitor, shifts, daily, op_dates: opDates, storage_ready: storageReady, blood_ready: bloodReady, fte },
        };
    } catch (error) {
        console.error('Get graphic sheet error:', error);
        set.status = 500;
        return { success: false, message: 'โหลดฟอร์มปรอทไม่สำเร็จ' };
    }
};

/** บันทึก/แก้ I/O ของหนึ่งเวร — หนึ่งเวรมีแถวเดียว บันทึกซ้ำคือแก้ค่าเดิม */
export const saveGraphicShift = async ({ body, set, user }: Context & { user?: unknown }) => {
    const actor = await resolveActor(user);
    if (!actor) { set.status = 401; return { success: false, message: 'ไม่พบบัญชีผู้ใช้ กรุณาเข้าสู่ระบบใหม่' }; }
    const b = (body ?? {}) as Record<string, unknown>;
    const an = String(b.an ?? '').trim();
    if (!an || !isDay(b.record_date) || !SHIFTS.includes(String(b.shift))) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุ AN วันที่ และเวร' };
    }
    const nums = ['oral_ml', 'parenteral_ml', 'intake_other1_ml', 'intake_other2_ml',
        'urine_ml', 'drainage_ml', 'output_other1_ml', 'output_other2_ml'] as const;
    const v: Record<string, number | string | null> = {};
    for (const k of nums) {
        const n = intOrNull(b[k], 20000);
        if (Number.isNaN(n)) { set.status = 400; return { success: false, message: `ค่าปริมาตรไม่ถูกต้อง (${k})` }; }
        v[k] = n;
    }
    for (const k of ['intake_other1_label', 'intake_other2_label', 'output_other1_label', 'output_other2_label']) {
        v[k] = textOrNull(b[k], 60);
    }

    /* เลือด: รายการถุง (ชนิด จำนวนยูนิต ml) · ml รวมคิดจากรายการเอง ไม่เชื่อยอดรวมจากหน้าจอเมื่อมีรายการ */
    const rawItems = Array.isArray(b.blood_items) ? b.blood_items as Record<string, unknown>[] : [];
    if (rawItems.length > 20) { set.status = 400; return { success: false, message: 'รายการเลือดเกิน 20 รายการต่อเวร' }; }
    const bloodItems: { product: string; units: number; ml: number }[] = [];
    for (const it of rawItems) {
        const product = String(it?.product ?? '').toUpperCase();
        const units = intOrNull(it?.units, 20);
        const ml = intOrNull(it?.ml, 5000);
        if (!BLOOD_PRODUCTS.includes(product)) { set.status = 400; return { success: false, message: `ชนิดเลือดไม่ถูกต้อง (${product || '-'})` }; }
        if (units === null || Number.isNaN(units) || units < 1) { set.status = 400; return { success: false, message: `จำนวนยูนิตของ ${product} ไม่ถูกต้อง` }; }
        if (ml === null || Number.isNaN(ml) || ml < 1) { set.status = 400; return { success: false, message: `ปริมาตรของ ${product} ไม่ถูกต้อง` }; }
        bloodItems.push({ product, units, ml });
    }
    const bloodMl = bloodItems.length ? bloodItems.reduce((a, x) => a + x.ml, 0) : intOrNull(b.blood_ml, 20000);
    const bloodLoss = intOrNull(b.blood_loss_ml, 20000);
    if (Number.isNaN(bloodMl) || (bloodMl !== null && bloodMl > 20000) || Number.isNaN(bloodLoss)) {
        set.status = 400; return { success: false, message: 'ปริมาตรเลือดไม่ถูกต้อง' };
    }
    const hasBlood = bloodItems.length > 0 || bloodMl !== null || bloodLoss !== null;

    const upsert = (blood: boolean) => nurse`
            INSERT INTO nursing_graphic_shift (
                an, ward_code, ward_name, record_date, shift,
                oral_ml, parenteral_ml, intake_other1_label, intake_other1_ml, intake_other2_label, intake_other2_ml,
                urine_ml, drainage_ml, output_other1_label, output_other1_ml, output_other2_label, output_other2_ml,
                ${blood ? nurse`blood_ml, blood_items, blood_loss_ml,` : nurse``}
                created_by, created_by_name, updated_by, updated_by_name)
            VALUES (
                ${an}, ${textOrNull(b.ward_code, 20)}, ${textOrNull(b.ward_name, 200)}, ${String(b.record_date)}::date, ${String(b.shift)},
                ${v.oral_ml}, ${v.parenteral_ml}, ${v.intake_other1_label}, ${v.intake_other1_ml}, ${v.intake_other2_label}, ${v.intake_other2_ml},
                ${v.urine_ml}, ${v.drainage_ml}, ${v.output_other1_label}, ${v.output_other1_ml}, ${v.output_other2_label}, ${v.output_other2_ml},
                ${blood ? nurse`${bloodMl}, ${bloodItems.length ? nurse.json(bloodItems) : null}, ${bloodLoss},` : nurse``}
                ${actor.username}, ${actor.fullname}, ${actor.username}, ${actor.fullname})
            ON CONFLICT (an, record_date, shift) DO UPDATE SET
                oral_ml = EXCLUDED.oral_ml, parenteral_ml = EXCLUDED.parenteral_ml,
                intake_other1_label = EXCLUDED.intake_other1_label, intake_other1_ml = EXCLUDED.intake_other1_ml,
                intake_other2_label = EXCLUDED.intake_other2_label, intake_other2_ml = EXCLUDED.intake_other2_ml,
                urine_ml = EXCLUDED.urine_ml, drainage_ml = EXCLUDED.drainage_ml,
                output_other1_label = EXCLUDED.output_other1_label, output_other1_ml = EXCLUDED.output_other1_ml,
                output_other2_label = EXCLUDED.output_other2_label, output_other2_ml = EXCLUDED.output_other2_ml,
                ${blood ? nurse`blood_ml = EXCLUDED.blood_ml, blood_items = EXCLUDED.blood_items, blood_loss_ml = EXCLUDED.blood_loss_ml,` : nurse``}
                ward_code = COALESCE(EXCLUDED.ward_code, nursing_graphic_shift.ward_code),
                ward_name = COALESCE(EXCLUDED.ward_name, nursing_graphic_shift.ward_name),
                updated_at = now(), updated_by = EXCLUDED.updated_by, updated_by_name = EXCLUDED.updated_by_name`;
    try {
        try {
            await upsert(true);
        } catch (e) {
            if (!missingColumn(e)) throw e;
            // ยังไม่ได้รัน SQL คอลัมน์เลือด: ไม่ได้กรอกเลือดก็บันทึกส่วนอื่นได้ตามเดิม
            if (hasBlood) { set.status = 503; return { success: false, message: 'ยังไม่ได้เพิ่มคอลัมน์เลือดในฐานข้อมูล (ต้องรัน sql/2026-12-01_graphic_blood.sql ก่อน)' }; }
            await upsert(false);
        }
        return { success: true };
    } catch (error) {
        if (missingTable(error)) { set.status = 503; return { success: false, message: 'ยังไม่ได้สร้างตารางของฟอร์มปรอท (ต้องรัน SQL ก่อน)' }; }
        console.error('Save graphic shift error:', error);
        set.status = 500;
        return { success: false, message: 'บันทึกไม่สำเร็จ' };
    }
};

/** บันทึก/แก้ข้อมูลรายวัน — หนึ่งวันมีแถวเดียว */
export const saveGraphicDaily = async ({ body, set, user }: Context & { user?: unknown }) => {
    const actor = await resolveActor(user);
    if (!actor) { set.status = 401; return { success: false, message: 'ไม่พบบัญชีผู้ใช้ กรุณาเข้าสู่ระบบใหม่' }; }
    const b = (body ?? {}) as Record<string, unknown>;
    const an = String(b.an ?? '').trim();
    if (!an || !isDay(b.record_date)) { set.status = 400; return { success: false, message: 'กรุณาระบุ AN และวันที่' }; }
    const stool = intOrNull(b.stool_count, 50);
    const urine = intOrNull(b.urine_count, 50);
    const wt = decOrNull(b.weight_kg, 400);
    const ht = decOrNull(b.height_cm, 250);
    if ([stool, urine, wt, ht].some(n => Number.isNaN(n))) { set.status = 400; return { success: false, message: 'ค่าตัวเลขไม่ถูกต้อง' }; }
    const type = b.patient_type ? String(b.patient_type) : null;
    if (type && !PATIENT_TYPES.includes(type)) { set.status = 400; return { success: false, message: 'ประเภทผู้ป่วยไม่ถูกต้อง' }; }

    try {
        await nurse`
            INSERT INTO nursing_graphic_daily (
                an, ward_code, ward_name, record_date, stool_count, urine_count, patient_type,
                weight_kg, height_cm, diet, is_operation_day, note,
                created_by, created_by_name, updated_by, updated_by_name)
            VALUES (
                ${an}, ${textOrNull(b.ward_code, 20)}, ${textOrNull(b.ward_name, 200)}, ${String(b.record_date)}::date,
                ${stool}, ${urine}, ${type}, ${wt}, ${ht}, ${textOrNull(b.diet, 100)}, ${b.is_operation_day === true}, ${textOrNull(b.note, 200)},
                ${actor.username}, ${actor.fullname}, ${actor.username}, ${actor.fullname})
            ON CONFLICT (an, record_date) DO UPDATE SET
                stool_count = EXCLUDED.stool_count, urine_count = EXCLUDED.urine_count, patient_type = EXCLUDED.patient_type,
                weight_kg = EXCLUDED.weight_kg, height_cm = EXCLUDED.height_cm, diet = EXCLUDED.diet,
                is_operation_day = EXCLUDED.is_operation_day, note = EXCLUDED.note,
                ward_code = COALESCE(EXCLUDED.ward_code, nursing_graphic_daily.ward_code),
                ward_name = COALESCE(EXCLUDED.ward_name, nursing_graphic_daily.ward_name),
                updated_at = now(), updated_by = EXCLUDED.updated_by, updated_by_name = EXCLUDED.updated_by_name`;
        return { success: true };
    } catch (error) {
        if (missingTable(error)) { set.status = 503; return { success: false, message: 'ยังไม่ได้สร้างตารางของฟอร์มปรอท (ต้องรัน SQL ก่อน)' }; }
        console.error('Save graphic daily error:', error);
        set.status = 500;
        return { success: false, message: 'บันทึกไม่สำเร็จ' };
    }
};

/**
 * ฟอร์มปรอท: ลงระดับผู้ป่วย (Level 1–5) และการดูแล (ปกติ/O2/HFNC/Vent) ของหนึ่งเวร — ข้อมูลที่ใช้คิด FTE
 * เขียนลงตารางเดียวกับหน้าบันทึกประจำวัน · ส่งว่างทั้งคู่ = ยกเลิกรายการของเวรนั้น (ผู้ป่วยไม่อยู่ในเวร / ลงผิด)
 * ผู้ป่วยต้องลงทะเบียนรับเข้าหอ (admission_list) ครอบคลุมวันนั้น ไม่งั้น FTE ไม่มีที่ให้นับ
 */
export const saveGraphicFte = async ({ body, set, user }: Context & { user?: unknown }) => {
    const b = (body ?? {}) as Record<string, unknown>;
    const an = String(b.an ?? '').trim();
    const date = b.record_date;
    const shiftTypeId = SHIFT_TYPE_ID[String(b.shift)];
    if (!an || !isDay(date) || !shiftTypeId) {
        set.status = 400;
        return { success: false, message: 'ข้อมูลไม่ครบ (AN / วัน / เวร)' };
    }
    const idOrNull = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
    const severity = idOrNull(b.severity_level_id);
    const care = idOrNull(b.care_level_id);

    try {
        /* รับเฉพาะรหัสที่มีจริงในตารางหลัก — ค่าแปลกปลอมจะทำให้สรุป FTE ผิดเงียบ ๆ */
        if (severity !== null) {
            const ok = Number.isInteger(severity) && (await nurse`SELECT 1 FROM admission_severity_level WHERE severity_level_id = ${severity}`).length > 0;
            if (!ok) { set.status = 400; return { success: false, message: 'ระดับผู้ป่วยไม่ถูกต้อง' }; }
        }
        if (care !== null) {
            const ok = Number.isInteger(care) && (await nurse`SELECT 1 FROM admission_shift_care_levels WHERE admission_shift_care_level_id = ${care} AND is_active = 'Y'`).length > 0;
            if (!ok) { set.status = 400; return { success: false, message: 'ประเภทการดูแลไม่ถูกต้อง' }; }
        }

        /* การลงทะเบียนที่ครอบวันนั้น (ผู้ป่วยย้ายหอ = มีหลายแถว เลือกแถวที่อยู่ในวันนั้น ล่าสุดก่อน) */
        const stay = await nurse`
            SELECT admission_list_id, hn FROM admission_list
            WHERE an = ${an}
              AND reg_datetime::date <= ${date}::date
              AND (discharge_datetime IS NULL OR discharge_datetime::date >= ${date}::date)
            ORDER BY reg_datetime DESC LIMIT 1`;
        if (!stay.length) {
            set.status = 409;
            return { success: false, message: 'ผู้ป่วยยังไม่ได้ลงทะเบียนรับเข้าหอในวันนี้ (หน้ารับผู้ป่วย) จึงยังลงระดับผู้ป่วยเพื่อคิด FTE ไม่ได้' };
        }
        const admissionListId = Number(stay[0].admission_list_id);
        const actor = await resolveActor(user);
        const actorUserId = actor?.userId ? Number(actor.userId) : null;

        if (severity === null && care === null) {
            const n = await softDeleteShiftDailyRecord({
                admission_list_id: admissionListId, shift_type_id: shiftTypeId, date, actorUserId, reason: 'ล้างจากฟอร์มปรอท',
            });
            return { success: true, message: n ? 'ล้างระดับผู้ป่วยของเวรนี้แล้ว' : 'เวรนี้ยังไม่มีข้อมูลให้ล้าง' };
        }
        await upsertShiftDailyRecord({
            admission_list_id: admissionListId, shift_type_id: shiftTypeId, date,
            careLevelId: care, severityLevelId: severity,
            hn: stay[0].hn ? String(stay[0].hn) : null, an, actorUserId,
        });
        return { success: true, message: 'บันทึกระดับผู้ป่วยแล้ว' };
    } catch (error) {
        console.error('Save graphic FTE error:', error);
        set.status = 500;
        return { success: false, message: 'บันทึกระดับผู้ป่วยไม่สำเร็จ' };
    }
};
