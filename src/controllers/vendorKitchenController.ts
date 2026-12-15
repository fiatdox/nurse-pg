import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import type { VendorContext } from '../middlewares/vendorMiddleware';
import { setTypeIds } from '../utils/foodBilling';
import { dietCatsOfFi, cleanCats } from '../utils/foodDiet';

/**
 * ใบงานประจำวันสำหรับบริษัทผู้รับจ้างทำอาหาร
 *
 * ต่างจากรายงานยอดเงิน (vendorReportController) ตรงที่ชุดนี้นับ "ยอดที่สั่ง"
 * ไม่ใช่ยอดที่งานโภชนาการรับแล้ว เพราะบริษัทต้องเอาไปเตรียมของและจัดถาด
 * ซึ่งเกิดก่อนการรับมอบ ถ้านับยอดที่รับแล้ว ใบงานจะว่างเปล่าทุกวัน
 *
 * ลำดับงาน: หอผู้ป่วยสั่ง → บริษัทเห็นทันที → งานโภชนาการตรวจรับภายหลัง (ตั้งต้นการจ่ายเงิน)
 * เดิมต้องรองานโภชนาการกดอนุมัติก่อนบริษัทจึงจะเห็น แต่อาหารเช้าสั่งหลัง 16.00 น.
 * ซึ่งงานโภชนาการเลิกงานแล้ว ไม่มีใครอนุมัติ — จึงเปิดให้บริษัทเห็นยอดสดตลอด
 * ยอดยังเปลี่ยนได้ (หอสั่งเพิ่ม/ยกเลิก) ใบงานจึงส่งรายการที่ยกเลิกไปด้วย ให้ครัวดึงถาดออกได้
 *
 * ทุกคิวรีกรองด้วย vendor_food_types ที่ผูกมากับ token เสมอ
 * บริษัทจึงเห็นเฉพาะประเภทอาหารที่ตัวเองรับผิดชอบ ไม่เห็นของเจ้าอื่น
 */

const isDate = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''));

type MaybeVendor = VendorContext | null;

/** ด่านเดียวกันทุก endpoint จะได้ไม่มีรูรั่วที่ใดที่หนึ่ง */
const gate = (vendor: MaybeVendor, set: any): string | null => {
    if (!vendor) {
        set.status = 401;
        return 'Unauthorized';
    }
    return null;
};

/**
 * สรุปยอดอาหารตามช่วงวันที่ รูปแบบเดียวกับใบที่งานโภชนาการใช้
 *
 * รับช่วงวันที่แทนวันเดียว ใบรายวันคือช่วงที่วันเริ่มเท่ากับวันจบ
 * จะได้ไม่ต้องมีสองคิวรีที่ทำเรื่องเดียวกันแล้วเพี้ยนจากกันทีหลัง
 */
export const vendorFoodSummary = async (
    { body, set, vendor }: { body: { date1: string; date2: string; ward?: string | null }; set: any; vendor: MaybeVendor }
) => {
    const denied = gate(vendor, set);
    if (denied) return { success: false, message: denied };

    const { date1, date2, ward } = body ?? {};
    if (!isDate(date1) || !isDate(date2)) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุวันที่ในรูปแบบ YYYY-MM-DD' };
    }
    if (date1 > date2) {
        set.status = 400;
        return { success: false, message: 'วันที่เริ่มต้นต้องไม่เกินวันที่สิ้นสุด' };
    }

    const types = vendor!.food_type_ids;
    if (types.length === 0) {
        return { success: true, data: { date1, date2, menus: [], beds: [], addons: [], cancelled: [] } };
    }

    try {
        const menus = await nurse`
            SELECT
                 fo.ward
                ,COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย') AS ward_name
                ,fo.meal
                ,m.name                                    AS meal_name
                ,fi.food_item_id
                ,fi.food_name
                ,fi.food_type_id
                ,ft.food_type_name
                ,${dietCatsOfFi()}                         AS categories
                ,COUNT(*)::int                             AS qty
                ,COUNT(*) FILTER (WHERE fo.recieve_order_status = 'Y')::int AS received
                ,COUNT(*) FILTER (WHERE NULLIF(TRIM(fo.addon), '') IS NOT NULL)::int AS with_addon
            FROM food_orders fo
            JOIN food_items fi      ON fi.food_item_id = fo.food_item_id
            LEFT JOIN food_types ft ON ft.food_type_id = fi.food_type_id
            LEFT JOIN meal m        ON m.meal = fo.meal
            LEFT JOIN ward w        ON w.his_code = fo.ward
            WHERE fo.order_date BETWEEN ${date1} AND ${date2}
              AND fo.cancelled_at IS NULL
              AND fi.food_type_id IN ${nurse(types)}
              ${ward ? nurse`AND fo.ward = ${ward}` : nurse``}
            GROUP BY fo.ward, w.ward_name, fo.meal, m.name,
                     fi.food_item_id, fi.food_name, fi.food_type_id, ft.food_type_name
            ORDER BY ward_name NULLS LAST, fo.meal, fi.food_name`;

        /*
          รายการรายเตียงครบทุกเตียง ไม่ใช่เฉพาะที่มีของเพิ่ม
          ครัวจัดถาดตามเตียง ต้องรู้ว่าเตียงไหนได้อาหารเฉพาะโรค (จืด เก๊าต์ ...) ไม่ใช่แค่ยอดรวม
          ส่งเตียงกับชื่อตามที่พิมพ์บนฉลากถาดอยู่แล้ว ไม่ส่ง HN / AN
        */
        const beds = await nurse`
            SELECT
                 fo.food_order_id
                ,fo.ward
                ,COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย') AS ward_name
                ,fo.meal
                ,m.name                                    AS meal_name
                ,TO_CHAR(fo.order_date, 'YYYY-MM-DD')      AS order_date
                ,al.bedno
                ,al.patient_name
                ,fi.food_name
                ,${dietCatsOfFi()}                         AS categories
                ,NULLIF(TRIM(fo.addon), '')                AS addon
                ,TO_CHAR(fo.create_datetime, 'DD/MM HH24:MI') AS ordered_at
            FROM food_orders fo
            JOIN food_items fi ON fi.food_item_id = fo.food_item_id
            -- เตียงจากทะเบียนรับเข้าที่ผูกกับคำสั่งนี้ตรง ๆ นับครบทุกคำสั่งให้ตรงกับยอดรวม
            LEFT JOIN admission_list al ON al.admission_list_id = fo.admission_list_id
            LEFT JOIN meal m ON m.meal = fo.meal
            LEFT JOIN ward w ON w.his_code = fo.ward
            WHERE fo.order_date BETWEEN ${date1} AND ${date2}
              AND fo.cancelled_at IS NULL
              AND fi.food_type_id IN ${nurse(types)}
              ${ward ? nurse`AND fo.ward = ${ward}` : nurse``}
            ORDER BY ward_name NULLS LAST, fo.meal, al.bedno, fo.food_order_id`;

        const bedRows = beds.map(r => ({
            food_order_id: Number(r.food_order_id),
            ward: r.ward,
            ward_name: sanitizeHTML(r.ward_name),
            meal: Number(r.meal),
            meal_name: sanitizeHTML(r.meal_name ?? ''),
            order_date: r.order_date,
            bedno: r.bedno,
            patient_name: sanitizeHTML(r.patient_name ?? ''),
            food_name: sanitizeHTML(r.food_name),
            categories: cleanCats(r.categories, x => String(sanitizeHTML(x))),
            addon: r.addon ? sanitizeHTML(r.addon) : null,
            ordered_at: r.ordered_at ?? null,
        }));

        /*
          รายการที่หอยกเลิกในช่วงเดียวกัน — บริษัทเห็นยอดสดและอาจเตรียมถาดไปแล้ว
          ต้องรู้ว่าเตียงไหนถูกยกเลิกเมื่อไร จะได้ไม่ส่งเกิน (ค่าอาหารนับเฉพาะที่ตรวจรับแล้วอยู่ดี)
        */
        const cancelled = await nurse`
            SELECT
                 fo.food_order_id
                ,fo.ward
                ,COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย') AS ward_name
                ,fo.meal
                ,m.name                                    AS meal_name
                ,TO_CHAR(fo.order_date, 'YYYY-MM-DD')      AS order_date
                ,al.bedno
                ,fi.food_name
                ,TO_CHAR(fo.cancelled_at, 'DD/MM HH24:MI') AS cancelled_at
            FROM food_orders fo
            JOIN food_items fi ON fi.food_item_id = fo.food_item_id
            LEFT JOIN admission_list al ON al.admission_list_id = fo.admission_list_id
            LEFT JOIN meal m ON m.meal = fo.meal
            LEFT JOIN ward w ON w.his_code = fo.ward
            WHERE fo.order_date BETWEEN ${date1} AND ${date2}
              AND fo.cancelled_at IS NOT NULL
              AND fi.food_type_id IN ${nurse(types)}
              ${ward ? nurse`AND fo.ward = ${ward}` : nurse``}
            ORDER BY fo.cancelled_at DESC`;

        return {
            success: true,
            data: {
                date1,
                date2,
                menus: menus.map(r => ({
                    ward: r.ward,
                    ward_name: sanitizeHTML(r.ward_name),
                    meal: Number(r.meal),
                    meal_name: sanitizeHTML(r.meal_name ?? ''),
                    food_item_id: Number(r.food_item_id),
                    food_name: sanitizeHTML(r.food_name),
                    food_type_id: Number(r.food_type_id),
                    food_type_name: sanitizeHTML(r.food_type_name ?? ''),
                    categories: cleanCats(r.categories, x => String(sanitizeHTML(x))),
                    qty: Number(r.qty),
                    received: Number(r.received),
                    with_addon: Number(r.with_addon),
                })),
                beds: bedRows,
                cancelled: cancelled.map(r => ({
                    food_order_id: Number(r.food_order_id),
                    ward: r.ward,
                    ward_name: sanitizeHTML(r.ward_name),
                    meal: Number(r.meal),
                    meal_name: sanitizeHTML(r.meal_name ?? ''),
                    order_date: r.order_date,
                    bedno: r.bedno,
                    food_name: sanitizeHTML(r.food_name),
                    cancelled_at: r.cancelled_at,
                })),
                // เดิมส่งเฉพาะรายการที่มีของเพิ่ม คงไว้ให้หน้าจอรุ่นเก่า
                addons: bedRows.filter(r => r.addon),
            },
        };
    } catch (error) {
        console.error('Vendor food summary error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/**
 * ยอดสั่งอาหารแยกตามหอผู้ป่วย x มื้อ x ประเภท
 *
 * ใช้เป็นใบส่งของ บอกว่าต้องส่งไปหอไหนกี่ถาด แยกตามประเภทอาหาร
 */
export const vendorWardSummary = async (
    { body, set, vendor }: { body: { date1: string; date2: string }; set: any; vendor: MaybeVendor }
) => {
    const denied = gate(vendor, set);
    if (denied) return { success: false, message: denied };

    const { date1, date2 } = body ?? {};
    if (!isDate(date1) || !isDate(date2)) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุวันที่ในรูปแบบ YYYY-MM-DD' };
    }
    if (date1 > date2) {
        set.status = 400;
        return { success: false, message: 'วันที่เริ่มต้นต้องไม่เกินวันที่สิ้นสุด' };
    }

    const types = vendor!.food_type_ids;
    if (types.length === 0) {
        return { success: true, data: { date1, date2, food_types: [], rows: [] } };
    }

    try {
        // ของว่างผู้บริจาคโลหิต (คิดเป็นชุด) ไม่ได้สั่งผ่านหอผู้ป่วย ไม่ต้องมีคอลัมน์ในใบจัดส่งรายหอ
        const setIds = await setTypeIds();
        const foodTypes = await nurse`
            SELECT food_type_id, food_type_name
            FROM food_types WHERE food_type_id IN ${nurse(types)}
              ${setIds.length ? nurse`AND food_type_id NOT IN ${nurse(setIds)}` : nurse``}
            ORDER BY food_type_id`;

        /*
          ทุกหอที่มีการสั่ง ต้องมีครบทุกมื้อ

          มื้อที่ไม่มีคนสั่งต้องเห็นเป็นศูนย์ ไม่ใช่หายไปทั้งแถว
          ไม่งั้นคนขับรถส่งของจะไม่รู้ว่า "หอนี้มื้อนี้ไม่มี" กับ "ลืมพิมพ์" ต่างกันตรงไหน
        */
        const rows = await nurse`
            WITH src AS (
                SELECT fo.ward, fo.meal, fi.food_type_id
                FROM food_orders fo
                JOIN food_items fi ON fi.food_item_id = fo.food_item_id
                WHERE fo.order_date BETWEEN ${date1} AND ${date2}
                  AND fo.cancelled_at IS NULL
                  AND fi.food_type_id IN ${nurse(types)}
            ), wards AS (
                SELECT DISTINCT ward FROM src
            )
            SELECT
                 wd.ward
                ,COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย') AS ward_name
                ,m.meal
                ,m.name                                    AS meal_name
                ,s.food_type_id
                ,COUNT(s.ward)::int                        AS qty
            FROM wards wd
            CROSS JOIN meal m
            LEFT JOIN src s  ON s.ward = wd.ward AND s.meal = m.meal
            LEFT JOIN ward w ON w.his_code = wd.ward
            GROUP BY wd.ward, w.ward_name, m.meal, m.name, s.food_type_id
            ORDER BY ward_name, m.meal, s.food_type_id`;

        /* ยุบเป็นหนึ่งแถวต่อ หอ x มื้อ แล้วกระจายประเภทเป็นคอลัมน์ ให้หน้าจอวาดตารางได้ตรงๆ */
        const byKey = new Map<string, {
            ward: string; ward_name: string; meal: number; meal_name: string;
            qty_by_type: Record<number, number>; total: number;
        }>();

        for (const r of rows) {
            const key = `${r.ward}|${r.meal}`;
            const cur = byKey.get(key) ?? {
                ward: String(r.ward),
                ward_name: String(sanitizeHTML(r.ward_name) ?? ''),
                meal: Number(r.meal),
                meal_name: String(sanitizeHTML(r.meal_name ?? '') ?? ''),
                qty_by_type: Object.fromEntries(types.map(t => [t, 0])),
                total: 0,
            };
            if (r.food_type_id !== null) {
                const id = Number(r.food_type_id);
                cur.qty_by_type[id] = (cur.qty_by_type[id] ?? 0) + Number(r.qty);
                cur.total += Number(r.qty);
            }
            byKey.set(key, cur);
        }

        const data = [...byKey.values()];

        return {
            success: true,
            data: {
                date1,
                date2,
                food_types: foodTypes.map(t => ({
                    food_type_id: Number(t.food_type_id),
                    food_type_name: sanitizeHTML(t.food_type_name),
                })),
                rows: data,
                summary: {
                    wards: new Set(data.map(r => r.ward)).size,
                    total: data.reduce((s, r) => s + r.total, 0),
                    by_type: Object.fromEntries(
                        types.map(t => [t, data.reduce((s, r) => s + (r.qty_by_type[t] ?? 0), 0)])
                    ),
                },
            },
        };
    } catch (error) {
        console.error('Vendor ward summary error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/**
 * ฉลากติดถาดอาหาร
 *
 * มีชื่อผู้ป่วยกับเตียงตามที่โรงพยาบาลกำหนด เพราะบริษัทเป็นผู้จัดถาด
 * ถ้าไม่มีชื่อ ถาดที่สลับกันจะตามกลับไม่ได้ว่าของใคร
 *
 * ส่งเฉพาะที่ปรากฏบนป้ายจริง ไม่ส่ง HN และ AN ออกไปด้วย
 * สองอันนั้นไม่ได้ถูกพิมพ์บนฉลาก การส่งออกไปจึงไม่มีประโยชน์กับงาน
 * มีแต่เพิ่มข้อมูลผู้ป่วยที่หลุดออกนอกโรงพยาบาลโดยเปล่าประโยชน์
 */
export const vendorTrayLabels = async (
    { body, set, vendor }: { body: { date: string; meal: number; ward?: string | null }; set: any; vendor: MaybeVendor }
) => {
    const denied = gate(vendor, set);
    if (denied) return { success: false, message: denied };

    const { date, meal, ward } = body ?? {};
    if (!isDate(date) || ![1, 2, 3].includes(Number(meal))) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุ date (YYYY-MM-DD) และ meal (1-3) ให้ถูกต้อง' };
    }

    const types = vendor!.food_type_ids;
    if (types.length === 0) {
        return { success: true, data: [] };
    }

    try {
        const rows = await nurse`
            SELECT
                 fo.food_order_id
                ,fo.ward
                ,COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย') AS ward_name
                ,al.bedno
                ,al.patient_name
                ,fi.food_name
                ,NULLIF(TRIM(fo.addon), '')                AS addon
                ,m.name                                    AS meal_name
            FROM food_orders fo
            -- เตียงจากทะเบียนรับเข้าที่ผูกกับคำสั่งนี้ตรง ๆ ไม่หาผ่าน AN (มี AN ที่มีทะเบียนค้างซ้ำ)
            JOIN admission_list al
              ON al.admission_list_id = fo.admission_list_id AND al.discharge_type_id = 0
            JOIN food_items fi ON fi.food_item_id = fo.food_item_id
            JOIN meal m        ON m.meal = fo.meal
            LEFT JOIN ward w   ON w.his_code = fo.ward
            WHERE fo.order_date = ${date}
              AND fo.meal = ${Number(meal)}
              AND fo.cancelled_at IS NULL
              AND fi.food_type_id IN ${nurse(types)}
              ${ward ? nurse`AND fo.ward = ${ward}` : nurse``}
            ORDER BY w.ward_name NULLS LAST, al.bedno, fo.food_order_id`;

        return {
            success: true,
            data: rows.map(r => ({
                food_order_id: Number(r.food_order_id),
                ward: r.ward,
                ward_name: sanitizeHTML(r.ward_name),
                bedno: r.bedno,
                patient_name: sanitizeHTML(r.patient_name ?? ''),
                food_name: sanitizeHTML(r.food_name),
                addon: r.addon ? sanitizeHTML(r.addon) : null,
                meal_name: sanitizeHTML(r.meal_name),
            })),
        };
    } catch (error) {
        console.error('Vendor tray labels error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/** รายชื่อหอที่บริษัทนี้มีรายการส่ง ใช้เป็นตัวเลือกในหน้าจอ ไม่ใช่ทะเบียนหอทั้งโรงพยาบาล */
export const vendorWards = async (
    { body, set, vendor }: { body: { date1: string; date2: string }; set: any; vendor: MaybeVendor }
) => {
    const denied = gate(vendor, set);
    if (denied) return { success: false, message: denied };

    const { date1, date2 } = body ?? {};
    if (!isDate(date1) || !isDate(date2)) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุวันที่ในรูปแบบ YYYY-MM-DD' };
    }

    const types = vendor!.food_type_ids;
    if (types.length === 0) return { success: true, data: [] };

    try {
        const rows = await nurse`
            SELECT DISTINCT fo.ward, COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย') AS ward_name
            FROM food_orders fo
            JOIN food_items fi ON fi.food_item_id = fo.food_item_id
            LEFT JOIN ward w   ON w.his_code = fo.ward
            WHERE fo.order_date BETWEEN ${date1} AND ${date2}
              AND fo.cancelled_at IS NULL
              AND fi.food_type_id IN ${nurse(types)}
            ORDER BY ward_name`;

        return {
            success: true,
            data: rows.map(r => ({ ward: r.ward, ward_name: sanitizeHTML(r.ward_name) })),
        };
    } catch (error) {
        console.error('Vendor wards error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
