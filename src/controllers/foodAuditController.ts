import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { isNutritionStaff } from './nutritionController';

/**
 * ตรวจรายการสั่งอาหารนอกเวลาของงานโภชนาการ
 *
 * หอผู้ป่วยสั่งตรงถึงบริษัทโดยไม่มีใครอนุมัติ (ดู vendorKitchenController)
 * ช่วงที่งานโภชนาการเลิกงาน (หลัง 16.00 น.) จึงไม่มีคนเห็นรายการแปลก ๆ
 * หน้านี้ให้คนของงานโภชนาการมาไล่ตรวจตอนเช้า ก่อนกดตรวจรับ (ซึ่งเป็นฐานของการจ่ายเงิน)
 *
 * ความผิดปกติที่ตรวจ:
 *   late_order   สั่งหลังเวลามื้อผ่านไปแล้ว — เสี่ยงคิดเงินมื้อที่ไม่ได้ส่งจริง
 *   late_cancel  ยกเลิกช่วงใกล้มื้อหรือหลังมื้อ — บริษัทอาจทำไปแล้ว
 *   duplicate    ผู้ป่วยคนเดียวมีหลายรายการในมื้อเดียว
 *   no_admission ไม่ผูกทะเบียนรับเข้า
 *   other_ward   ทะเบียนรับเข้าตอนนี้อยู่หออื่น (ย้ายหอแล้วยังสั่งที่หอเดิม)
 *   discharged   จำหน่ายก่อนเวลามื้อแต่ยังมีรายการ
 *   ward_spike / ward_over_bed  ยอดหอสูงกว่าค่าเฉลี่ย 7 วันชัดเจน หรือเกินจำนวนเตียง
 */

/** เวลามื้อโดยประมาณ ใช้ตัดสินว่า "สั่งหลังมื้อ" — ปรับที่นี่ที่เดียว */
export const MEAL_TIME: Record<number, string> = { 1: '06:00', 2: '11:00', 3: '16:00' };
/** ยกเลิกภายในกี่ชั่วโมงก่อนมื้อจึงถือว่าช้า (บริษัทเตรียมของแล้ว) */
const LATE_CANCEL_HOURS = 2;
/** งานโภชนาการเลิกงาน — ช่วงตรวจเริ่ม 16.00 น. ของวันก่อน */
const OFF_HOUR = '16:00';

const isDate = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''));
const prevDay = (d: string) => {
    const x = new Date(`${d}T00:00:00Z`);
    x.setUTCDate(x.getUTCDate() - 1);
    return x.toISOString().slice(0, 10);
};

export const getFoodAudit = async (
    { body, set, user }: { body: { date: string; scope?: 'night' | 'day' }; set: any; user?: unknown }
) => {
    const { date, scope = 'night' } = body ?? {};
    if (!isDate(date)) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุวันที่ในรูปแบบ YYYY-MM-DD' };
    }
    // มีชื่อผู้ป่วย เตียง AN — เปิดให้เฉพาะงานโภชนาการ (และผู้ดูแลระบบ)
    const { ok } = await isNutritionStaff(user);
    if (!ok) {
        set.status = 403;
        return { success: false, message: 'เฉพาะเจ้าหน้าที่งานโภชนาการเท่านั้น' };
    }

    try {
        return { success: true, data: await loadFoodAudit(date, scope) };
    } catch (error) {
        console.error('Food audit error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/** แยกจาก handler เพื่อให้ทดสอบคิวรีได้โดยไม่ต้องผ่านสิทธิ์ */
export const loadFoodAudit = async (date: string, scope: 'night' | 'day') => {
    // นอกเวลา = 16.00 น. วันก่อน ถึง 08.00 น. · ทั้งวัน = 16.00 น. วันก่อน ถึง 16.00 น. (วันหยุดไม่มีคนทั้งวัน)
    const ws = `${prevDay(date)} ${OFF_HOUR}:00`;
    const we = `${date} ${scope === 'day' ? OFF_HOUR : '08:00'}:00`;

    const rows = await nurse`
        WITH a AS (
            SELECT fo.*,
                   (fo.order_date + CASE fo.meal WHEN 1 THEN ${MEAL_TIME[1]}::time
                                                 WHEN 2 THEN ${MEAL_TIME[2]}::time
                                                 ELSE ${MEAL_TIME[3]}::time END) AS meal_at
            FROM food_orders fo
            WHERE (fo.create_datetime >= ${ws}::timestamp AND fo.create_datetime < ${we}::timestamp)
               OR (fo.cancelled_at    >= ${ws}::timestamp AND fo.cancelled_at    < ${we}::timestamp)
        )
        SELECT
             a.food_order_id
            ,a.ward
            ,COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย')   AS ward_name
            ,TO_CHAR(a.order_date, 'YYYY-MM-DD')        AS order_date
            ,a.meal
            ,m.name                                      AS meal_name
            ,fi.food_name
            ,al.an
            ,al.bedno
            ,al.patient_name
            ,COALESCE(wa.ward_name, al.ward)             AS adm_ward_name
            ,TO_CHAR(a.create_datetime, 'YYYY-MM-DD HH24:MI') AS created_at
            ,TO_CHAR(a.cancelled_at,    'YYYY-MM-DD HH24:MI') AS cancelled_at
            ,a.cancelled_by_name
            ,a.cancel_reason
            ,TO_CHAR(a.meal_at, 'YYYY-MM-DD HH24:MI')    AS meal_at
            ,(a.create_datetime >= ${ws}::timestamp AND a.create_datetime < ${we}::timestamp) AS created_in_window
            ,(a.cancelled_at    >= ${ws}::timestamp AND a.cancelled_at    < ${we}::timestamp) AS cancelled_in_window
            ,(a.create_datetime > a.meal_at)             AS late_order
            ,(a.cancelled_at > a.meal_at - make_interval(hours => ${LATE_CANCEL_HOURS})) AS late_cancel
            ,(SELECT COUNT(*) FROM food_orders x
               WHERE x.admission_list_id = a.admission_list_id AND x.order_date = a.order_date
                 AND x.meal = a.meal AND x.cancelled_at IS NULL)::int AS same_meal_active
            ,(a.admission_list_id IS NULL)               AS no_admission
            ,(al.admission_list_id IS NOT NULL AND al.ward IS DISTINCT FROM a.ward) AS other_ward
            ,(al.discharge_type_id IS NOT NULL AND al.discharge_type_id <> 0
              AND al.discharge_datetime IS NOT NULL AND al.discharge_datetime <= a.meal_at) AS discharged
            ,TO_CHAR(al.discharge_datetime, 'YYYY-MM-DD HH24:MI') AS discharge_at
        FROM a
        JOIN food_items fi          ON fi.food_item_id = a.food_item_id
        LEFT JOIN meal m            ON m.meal = a.meal
        LEFT JOIN ward w            ON w.his_code = a.ward
        LEFT JOIN admission_list al ON al.admission_list_id = a.admission_list_id
        LEFT JOIN ward wa           ON wa.his_code = al.ward
        ORDER BY GREATEST(a.create_datetime, COALESCE(a.cancelled_at, a.create_datetime)) DESC, a.food_order_id`;

    const items = rows.map(r => {
        const active = !r.cancelled_at;
        const flags: string[] = [];
        if (r.created_in_window && r.late_order) flags.push('late_order');
        if (r.cancelled_in_window && r.late_cancel) flags.push('late_cancel');
        if (active && Number(r.same_meal_active) > 1) flags.push('duplicate');
        if (active && r.no_admission) flags.push('no_admission');
        if (active && r.other_ward) flags.push('other_ward');
        if (active && r.discharged) flags.push('discharged');
        return {
            food_order_id: Number(r.food_order_id),
            action: r.cancelled_in_window ? 'cancel' : 'order',
            ward: r.ward,
            ward_name: sanitizeHTML(r.ward_name),
            order_date: r.order_date,
            meal: Number(r.meal),
            meal_name: sanitizeHTML(r.meal_name ?? ''),
            meal_at: r.meal_at,
            food_name: sanitizeHTML(r.food_name),
            an: r.an ?? null,
            bedno: r.bedno ?? null,
            patient_name: r.patient_name ? sanitizeHTML(r.patient_name) : null,
            adm_ward_name: r.adm_ward_name ? sanitizeHTML(r.adm_ward_name) : null,
            created_at: r.created_at,
            cancelled_at: r.cancelled_at ?? null,
            cancelled_by_name: r.cancelled_by_name ? sanitizeHTML(r.cancelled_by_name) : null,
            cancel_reason: r.cancel_reason ? sanitizeHTML(r.cancel_reason) : null,
            same_meal_active: Number(r.same_meal_active),
            discharge_at: r.discharge_at ?? null,
            flags,
        };
    });

    /*
      ยอดรายหอ×มื้อของวันที่ตรวจ เทียบค่าเฉลี่ย 7 วันก่อนหน้า (เฉพาะวันที่มีการสั่ง) และจำนวนเตียงของหอ
      สูงผิดปกติ = เกินจำนวนเตียง หรือ ≥ 1.5 เท่าของค่าเฉลี่ยและมากกว่าอย่างน้อย 3 ที่
    */
    const wardRows = await nurse`
        WITH cur AS (
            SELECT ward, meal, COUNT(*)::int AS qty, COUNT(DISTINCT admission_list_id)::int AS patients
            FROM food_orders
            WHERE order_date = ${date} AND cancelled_at IS NULL
            GROUP BY ward, meal
        ), hist AS (
            SELECT ward, meal, ROUND(AVG(c), 1)::float AS avg7
            FROM (
                SELECT ward, meal, order_date, COUNT(*) AS c
                FROM food_orders
                WHERE order_date BETWEEN (${date}::date - 7) AND (${date}::date - 1) AND cancelled_at IS NULL
                GROUP BY ward, meal, order_date
            ) x
            GROUP BY ward, meal
        )
        SELECT cur.ward, cur.meal, m.name AS meal_name, cur.qty, cur.patients, hist.avg7,
               w.bed, COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย') AS ward_name
        FROM cur
        LEFT JOIN hist ON hist.ward = cur.ward AND hist.meal = cur.meal
        LEFT JOIN ward w ON w.his_code = cur.ward
        LEFT JOIN meal m ON m.meal = cur.meal
        ORDER BY w.ward_name NULLS LAST, cur.meal`;

    const wards = wardRows.map(r => {
        const qty = Number(r.qty);
        const avg7 = r.avg7 === null ? null : Number(r.avg7);
        const bed = r.bed === null ? null : Number(r.bed);
        const flags: string[] = [];
        if (bed && bed > 0 && qty > bed) flags.push('ward_over_bed');
        if (avg7 && avg7 > 0 && qty >= avg7 * 1.5 && qty - avg7 >= 3) flags.push('ward_spike');
        return {
            ward: r.ward,
            ward_name: sanitizeHTML(r.ward_name),
            meal: Number(r.meal),
            meal_name: sanitizeHTML(r.meal_name ?? ''),
            qty, patients: Number(r.patients), avg7, bed, flags,
        };
    });

    return {
    date, scope, window: { from: ws.slice(0, 16), to: we.slice(0, 16) },
    rules: { meal_time: MEAL_TIME, late_cancel_hours: LATE_CANCEL_HOURS },
    items, wards,
    };
};
