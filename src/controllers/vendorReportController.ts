import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { NPO_FOOD_TYPE_ID } from './foodItemController';
import type { VendorContext } from '../middlewares/vendorMiddleware';
import { dailyBills, byContract, byDay, byMonth, grandTotal, wardMeals, snackBills, snackByContract, snackTotal } from '../utils/foodBilling';
import { roundUpMoney } from '../utils/money';

/** ช่วงสัญญารวมของบริษัท (ต้นสุด–ปลายสุด · null = ยังไม่กำหนดวันสิ้นสุด) ให้หน้าจอจำกัดวันที่เลือกได้ */
const contractWindow = async (vendorId: number) => {
    const [r] = await nurse`
        SELECT TO_CHAR(MIN(effective_from), 'YYYY-MM-DD') AS date_from
             , CASE WHEN BOOL_OR(effective_to IS NULL) THEN NULL ELSE TO_CHAR(MAX(effective_to), 'YYYY-MM-DD') END AS date_to
             , COUNT(*)::int AS n
        FROM food_type_prices WHERE vendor_id = ${vendorId}`;
    return r && Number(r.n) > 0 ? { date_from: r.date_from as string, date_to: (r.date_to as string | null) ?? null } : null;
};

/**
 * รายงานสำหรับบริษัทผู้รับจ้างทำอาหาร
 *
 * ใช้กติกาคิดเงินเดียวกับหน้าคิดเงินของโรงพยาบาลทุกประการ
 * (นับเฉพาะมื้อที่งานโภชนาการรับมอบแล้ว · ครบ meals_per_day = วันเต็ม ·
 *  เศษมื้อคิดตามสัดส่วน · ราคาต่อวันแยกตามประเภทและช่วงสัญญา)
 * ถ้าสองฝั่งคิดคนละแบบ ตัวเลขจะไม่ตรงกันแล้วเถียงกันไม่จบ
 *
 * สิ่งที่ต่างจากรายงานฝั่งโรงพยาบาล:
 *   - จับคู่ราคาเฉพาะสัญญาที่เป็นของบริษัทนี้ มื้อที่อยู่นอกช่วงสัญญาของตัวเอง
 *     จะขึ้นว่ายังไม่มีราคา ไม่ใช่ถูกคิดด้วยราคาของบริษัทอื่นที่รับช่วงต่อ
 *   - กรองด้วย vendor_id ที่ผูกมากับ token เสมอ ไม่รับจาก body
 *   - ไม่มี HN, AN, ชื่อผู้ป่วย หรือรายการอาหารรายคน ออกไปเลยแม้แต่ฟิลด์เดียว
 *   - ไม่มียอดของประเภทอาหารที่บริษัทอื่นรับผิดชอบ
 */

const isDate = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''));

interface Body { date1: string; date2: string }

/*
  vendorMiddleware กันไว้แล้วว่า vendor ต้องไม่เป็น null ถึงจะมาถึงตรงนี้
  แต่ชนิดที่ derive คืนออกมาเป็นยูเนียน ตัวตรวจชนิดจึงยังไม่รู้
  ประกาศเป็น null ได้แล้วตัดจบตรงนี้ ดีกว่าใส่ any ซึ่งจะปิดตาตัวตรวจทั้งก้อน
*/
type MaybeVendor = VendorContext | null;

/** ตรวจช่วงวันที่ให้เหมือนกันทุก endpoint จะได้ไม่มีรูรั่วที่ใดที่หนึ่ง */
const checkRange = (body: Body, set: any): string | null => {
    const { date1, date2 } = body ?? {};
    if (!isDate(date1) || !isDate(date2)) {
        set.status = 400;
        return 'กรุณาระบุวันที่ในรูปแบบ YYYY-MM-DD';
    }
    if (date1 > date2) {
        set.status = 400;
        return 'วันที่เริ่มต้นต้องไม่เกินวันที่สิ้นสุด';
    }
    const days = Math.floor((Date.parse(date2) - Date.parse(date1)) / 86400000) + 1;
    if (days > 400) {
        set.status = 400;
        return 'เลือกช่วงได้ไม่เกิน 400 วันต่อครั้ง';
    }
    return null;
};

/**
 * ยอดรวมของบริษัท แยกตามประเภทอาหารและช่วงสัญญา
 *
 * นี่คือหน้าหลักที่บริษัทใช้เทียบกับใบวางบิลของตัวเอง
 */
export const vendorSummary = async (
    { body, set, vendor }: { body: Body; set: any; vendor: MaybeVendor }
) => {
    if (!vendor) { set.status = 401; return { success: false, message: 'Unauthorized' }; }

    const error = checkRange(body, set);
    if (error) return { success: false, message: error };

    const { date1, date2 } = body;

    /*
      บริษัทที่ยังไม่ผูกประเภทอาหาร ต้องได้รายงานเปล่า ไม่ใช่เห็นทุกประเภท

      ถ้าปล่อยให้ IN () ว่างแล้วกลายเป็นไม่กรอง บริษัทที่เพิ่งสร้างบัญชี
      แต่ยังไม่ได้ตั้งค่าจะเห็นยอดของทุกเจ้าทันที การพลาดแบบนี้เงียบมาก
      เพราะระบบยังทำงานได้ปกติ จึงต้องตัดจบตั้งแต่ก่อนยิงคิวรี
    */
    if (vendor.food_type_ids.length === 0) {
        return {
            success: true,
            data: { date1, date2, contract_window: null, rows: [], days: [], months: [], wards: [], total_amount: 0, total_meals: 0, pending_meals: 0, full_days: 0, remainder_meals: 0, unpriced_meals: 0 },
        };
    }

    try {
        /*
          ประมวลผลได้เฉพาะวันที่อยู่ในสัญญาของบริษัทนี้ (dailyBills ตัดวันที่ไม่มีสัญญาครอบคลุมทิ้ง)
          เงินคิดรายวัน × ประเภท ด้วยกติกาเดียวกับหน้าคิดเงินของโรงพยาบาล (utils/foodBilling)
        */
        const scope = { vendor_id: vendor.vendor_id, food_type_ids: vendor.food_type_ids };
        const [daily, wards, snackDays] = await Promise.all([dailyBills(date1, date2, scope), wardMeals(date1, date2, scope), snackBills(date1, date2, scope)]);
        const total = grandTotal(daily);
        /* ค่าของว่างผู้บริจาคโลหิต (ถ้าบริษัทผูกประเภทนี้ไว้): จำนวนชุด × ราคาต่อชุดตามสัญญาของบริษัท */
        const snackContracts = snackByContract(snackDays);
        const snack = snackTotal(snackContracts);
        return {
            success: true,
            data: {
                date1,
                date2,
                contract_window: await contractWindow(vendor.vendor_id),
                rows: byContract(daily),
                days: byDay(daily),
                months: byMonth(daily),
                wards,
                snacks: { by_contract: snackContracts, days: snackDays, total: snack },
                total_meals: total.meals,
                total_amount: total.amount,
                snack_amount: snack.amount,
                grand_amount: roundUpMoney(total.amount + snack.amount),
                pending_meals: total.pending_meals,
                full_days: total.full_days,
                remainder_meals: total.remainder_meals,
                // ช่วงที่บริษัทเห็นมีสัญญาครอบคลุมทุกวันอยู่แล้ว จึงไม่มีมื้อที่ "ยังไม่มีราคา"
                unpriced_meals: total.unpriced_meals,
            },
        };
    } catch (error) {
        console.error('Vendor summary error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/**
 * แจกแจงรายวัน × ประเภท สำหรับให้บริษัทไล่ตรวจว่ายอดไม่ตรงตรงวันไหน
 *
 * ไม่มียอดเงินรายวัน เพราะเงินคิดแบบครบสามมื้อเป็นวันเต็ม
 * ถ้าใส่เงินรายวันแล้วบวกเอง ผลรวมจะไม่ตรงกับยอดในหน้าสรุป
 * ด้วยเหตุผลเดียวกับที่ตารางไขว้ฝั่งโรงพยาบาลไม่มียอดเงิน
 */
export const vendorDaily = async (
    { body, set, vendor }: { body: Body; set: any; vendor: MaybeVendor }
) => {
    if (!vendor) { set.status = 401; return { success: false, message: 'Unauthorized' }; }

    const error = checkRange(body, set);
    if (error) return { success: false, message: error };

    const { date1, date2 } = body;

    if (vendor.food_type_ids.length === 0) {
        return { success: true, data: { date1, date2, rows: [] } };
    }

    try {
        const rows = await nurse`
            SELECT
                 TO_CHAR(fo.order_date, 'YYYY-MM-DD') AS order_date
                ,fi.food_type_id
                ,ft.food_type_name
                ,fo.meal
                ,COALESCE(m.name, '-') AS meal_name
                ,COUNT(*) FILTER (WHERE fo.recieve_order_status = 'Y')::int              AS meals
                ,COUNT(*) FILTER (WHERE fo.recieve_order_status IS DISTINCT FROM 'Y')::int AS pending_meals
            FROM food_orders fo
            JOIN food_items fi      ON fi.food_item_id = fo.food_item_id
            LEFT JOIN food_types ft ON ft.food_type_id = fi.food_type_id
            LEFT JOIN meal m        ON m.meal = fo.meal
            WHERE fo.order_date BETWEEN ${date1} AND ${date2}
              AND fo.cancelled_at IS NULL
              AND fi.food_type_id <> ${NPO_FOOD_TYPE_ID}
              AND fi.food_type_id IN ${nurse(vendor.food_type_ids)}
              -- เฉพาะวันที่มีสัญญาของบริษัทนี้ครอบคลุมประเภทนั้น (ประมวลผลได้แค่ช่วงสัญญา)
              AND EXISTS (
                  SELECT 1 FROM food_type_prices fp
                  WHERE fp.vendor_id = ${vendor.vendor_id} AND fp.food_type_id = fi.food_type_id
                    AND fp.effective_from <= fo.order_date
                    AND (fp.effective_to IS NULL OR fp.effective_to >= fo.order_date))
            GROUP BY 1, 2, 3, 4, 5
            ORDER BY order_date, fi.food_type_id, fo.meal`;

        return {
            success: true,
            data: {
                date1,
                date2,
                rows: rows.map(r => ({
                    order_date: r.order_date,
                    food_type_id: Number(r.food_type_id),
                    food_type_name: sanitizeHTML(r.food_type_name ?? ''),
                    meal: Number(r.meal),
                    meal_name: sanitizeHTML(r.meal_name),
                    meals: Number(r.meals),
                    pending_meals: Number(r.pending_meals),
                })),
            },
        };
    } catch (error) {
        console.error('Vendor daily error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/**
 * สัญญาราคาของบริษัทนี้ ให้เทียบได้ว่าระบบใช้ราคาอะไรอยู่
 *
 * เกณฑ์คือ "สัญญาเป็นของบริษัทนี้" ไม่ใช่ "ประเภทอาหารที่บริษัทนี้ทำ"
 * สองอย่างนี้ไม่เท่ากัน บริษัทอาจมีสัญญาที่ยังไม่เริ่มหรือหมดอายุไปแล้ว
 * ซึ่งไม่ได้ผูกอยู่ใน vendor_food_types แต่ยังต้องเห็นเพื่อสอบยันยอดย้อนหลัง
 */
export const vendorContracts = async (
    { set, vendor }: { set: any; vendor: MaybeVendor }
) => {
    if (!vendor) { set.status = 401; return { success: false, message: 'Unauthorized' }; }

    try {
        const rows = await nurse`
            SELECT p.food_type_id, ft.food_type_name, p.price_per_day, p.meals_per_day
                 , TO_CHAR(p.effective_from, 'YYYY-MM-DD') AS effective_from
                 , TO_CHAR(p.effective_to,   'YYYY-MM-DD') AS effective_to
                 , p.contract_note
            FROM food_type_prices p
            LEFT JOIN food_types ft ON ft.food_type_id = p.food_type_id
            -- เห็นเฉพาะสัญญาของบริษัทตัวเอง ไม่เห็นของรอบที่เจ้าอื่นรับช่วงต่อ
            WHERE p.vendor_id = ${vendor.vendor_id}
            ORDER BY p.food_type_id, p.effective_from DESC`;

        return {
            success: true,
            data: rows.map(r => ({
                food_type_id: Number(r.food_type_id),
                food_type_name: sanitizeHTML(r.food_type_name ?? ''),
                price_per_day: Number(r.price_per_day),
                meals_per_day: Number(r.meals_per_day),
                effective_from: r.effective_from,
                effective_to: r.effective_to,
                contract_note: r.contract_note ? sanitizeHTML(r.contract_note) : null,
            })),
        };
    } catch (error) {
        console.error('Vendor contracts error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
