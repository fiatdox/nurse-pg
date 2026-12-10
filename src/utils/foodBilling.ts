import { nurse } from '../db';
import { roundUpMoney } from './money';
import { sanitizeHTML } from './sanitize';
import { NPO_FOOD_TYPE_ID } from '../controllers/foodItemController';

/**
 * กติกาคิดเงินค่าอาหาร — ตัวเดียวใช้ทั้งหน้าคิดเงินของโรงพยาบาลและรายงานของบริษัท
 *
 * คิดเป็น "รายวัน × ประเภทอาหาร" (รวมทุกหอในวันนั้น):
 *   มื้อที่รับแล้วของประเภทนั้นในวันนั้น ÷ meals_per_day (ปกติ 3)
 *     ส่วนที่ครบ = วันเต็ม × ราคาต่อวันตามสัญญาของประเภทนั้น
 *     เศษ (1–2 มื้อ) = มื้อละ ราคาต่อวัน ÷ meals_per_day
 *   เช่น สามัญ 142 บาท/วัน วันนี้รับ 31 มื้อ = 10 วันเต็ม (1,420) + 1 มื้อ × 47.34 = 1,467.34
 *
 * ทำไมคิดรายวัน ไม่ใช่รวมทั้งเดือนแล้วค่อยหาร:
 *   ยอดรายวันกับยอดรายเดือนจะได้ตรงกันเสมอ (รายเดือน = ผลรวมรายวัน)
 *   บริษัทกับงานโภชนาการไล่ตรวจได้ทีละวัน ไม่มีตัวเลขสองชุดที่อธิบายกันไม่ได้
 *
 * นับเฉพาะมื้อที่งานโภชนาการกดรับแล้ว · มื้อที่วันนั้นไม่มีสัญญาครอบคลุม = คิดเงินไม่ได้ (ต้องแสดงแยก)
 * ทุกจำนวนเงินปัดขึ้นสองตำแหน่งด้วย roundUpMoney ตัวเดียวกับทั้งระบบ
 */

export interface Bill {
    full_days: number;
    remainder_meals: number;
    price_per_meal: number | null;
    day_amount: number | null;
    remainder_amount: number | null;
    amount: number | null;
    has_price: boolean;
}

/** คิดเงินของ "หนึ่งวัน หนึ่งประเภท" */
export const billOf = (meals: number, priceDay: number | null, perDay: number | null): Bill => {
    const hasPrice = priceDay !== null && perDay !== null && perDay > 0;
    if (!hasPrice) {
        return { full_days: 0, remainder_meals: 0, price_per_meal: null, day_amount: null, remainder_amount: null, amount: null, has_price: false };
    }
    const fullDays = Math.floor(meals / perDay!);
    const remainder = meals % perDay!;
    const perMeal = roundUpMoney(priceDay! / perDay!);
    const dayAmount = roundUpMoney(fullDays * priceDay!);
    const remAmount = roundUpMoney(remainder * perMeal);
    return {
        full_days: fullDays, remainder_meals: remainder, price_per_meal: perMeal,
        day_amount: dayAmount, remainder_amount: remAmount, amount: roundUpMoney(dayAmount + remAmount), has_price: true,
    };
};

/** หนึ่งวัน หนึ่งประเภท พร้อมสัญญาที่ครอบคลุมวันนั้น และเงินที่คิดได้ */
export interface DayTypeBill extends Bill {
    order_date: string;
    food_type_id: number;
    food_type_name: string;
    meals: number;
    pending_meals: number;
    food_type_price_id: number | null;
    price_per_day: number | null;
    meals_per_day: number | null;
    effective_from: string | null;
    effective_to: string | null;
    contract_note: string | null;
    vendor_id: number | null;
    /** บริษัทคู่สัญญาของราคาที่ใช้ (ใบสรุปเบิกจ่ายแยกตามบริษัท) */
    vendor_name: string | null;
}

/**
 * ยอดรายวัน × ประเภท (ไม่รวมงดอาหาร) พร้อมคิดเงิน
 *
 * vendor ระบุ = รายงานของบริษัท:
 *   - เฉพาะประเภทที่บริษัทผูกไว้ (food_type_ids มาจาก token ไม่ใช่ client)
 *   - จับคู่เฉพาะสัญญาของบริษัทนี้
 *   - วันที่ไม่มีสัญญาของบริษัทครอบคลุม ตัดออกทั้งแถว — ประมวลผลได้เฉพาะช่วงสัญญา
 */
export const dailyBills = async (date1: string, date2: string, vendor?: { vendor_id: number; food_type_ids: number[] }): Promise<DayTypeBill[]> => {
    if (vendor && vendor.food_type_ids.length === 0) return [];
    const rows = await nurse`
        WITH daily AS (
            SELECT fo.order_date, fi.food_type_id
                 , COUNT(*) FILTER (WHERE fo.recieve_order_status = 'Y')::int              AS meals
                 , COUNT(*) FILTER (WHERE fo.recieve_order_status IS DISTINCT FROM 'Y')::int AS pending_meals
            FROM food_orders fo
            JOIN food_items fi ON fi.food_item_id = fo.food_item_id
            WHERE fo.order_date BETWEEN ${date1} AND ${date2}
              AND fo.cancelled_at IS NULL
              AND fi.food_type_id <> ${NPO_FOOD_TYPE_ID}
              ${vendor ? nurse`AND fi.food_type_id IN ${nurse(vendor.food_type_ids)}` : nurse``}
            GROUP BY 1, 2
        )
        SELECT TO_CHAR(d.order_date, 'YYYY-MM-DD') AS order_date, d.food_type_id, ft.food_type_name, d.meals, d.pending_meals
             , p.food_type_price_id, p.price_per_day, p.meals_per_day, p.vendor_id
             , TO_CHAR(p.effective_from, 'YYYY-MM-DD') AS effective_from
             , TO_CHAR(p.effective_to,   'YYYY-MM-DD') AS effective_to
             , p.contract_note
             , v.vendor_name
        FROM daily d
        LEFT JOIN food_types ft ON ft.food_type_id = d.food_type_id
        LEFT JOIN LATERAL (
            SELECT fp.food_type_price_id, fp.price_per_day, fp.meals_per_day, fp.vendor_id,
                   fp.effective_from, fp.effective_to, fp.contract_note
            FROM food_type_prices fp
            WHERE fp.food_type_id = d.food_type_id
              ${vendor ? nurse`AND fp.vendor_id = ${vendor.vendor_id}` : nurse``}
              AND fp.effective_from <= d.order_date
              AND (fp.effective_to IS NULL OR fp.effective_to >= d.order_date)
            ORDER BY fp.effective_from DESC
            LIMIT 1
        ) p ON TRUE
        LEFT JOIN vendors v ON v.vendor_id = p.vendor_id
        ${vendor ? nurse`WHERE p.food_type_price_id IS NOT NULL` : nurse``}
        ORDER BY d.order_date, d.food_type_id`;

    return rows.map(r => {
        const meals = Number(r.meals);
        const priceDay = r.price_per_day === null ? null : Number(r.price_per_day);
        const perDay = r.meals_per_day === null ? null : Number(r.meals_per_day);
        return {
            order_date: String(r.order_date),
            food_type_id: Number(r.food_type_id),
            food_type_name: String(sanitizeHTML(r.food_type_name ?? '') ?? '') || 'ไม่ระบุประเภท',
            meals,
            pending_meals: Number(r.pending_meals),
            food_type_price_id: r.food_type_price_id === null ? null : Number(r.food_type_price_id),
            price_per_day: priceDay,
            meals_per_day: perDay,
            effective_from: r.effective_from ?? null,
            effective_to: r.effective_to ?? null,
            contract_note: r.contract_note ? String(sanitizeHTML(r.contract_note)) : null,
            vendor_id: r.vendor_id === null ? null : Number(r.vendor_id),
            vendor_name: r.vendor_name ? String(sanitizeHTML(r.vendor_name)) : null,
            ...billOf(meals, priceDay, perDay),
        };
    });
};

/** ผลรวมของหลายวัน (ประเภท/สัญญา/เดือน) — เงินรวมจากยอดรายวัน ไม่คิดใหม่ */
export interface BillTotal {
    meals: number;
    pending_meals: number;
    full_days: number;
    remainder_meals: number;
    day_amount: number;
    remainder_amount: number;
    amount: number;
    unpriced_meals: number;
    days: number;
    first_date: string | null;
    last_date: string | null;
}
const emptyTotal = (): BillTotal => ({
    meals: 0, pending_meals: 0, full_days: 0, remainder_meals: 0, day_amount: 0, remainder_amount: 0, amount: 0,
    unpriced_meals: 0, days: 0, first_date: null, last_date: null,
});
export const addTo = (t: BillTotal, r: DayTypeBill) => {
    t.meals += r.meals;
    t.pending_meals += r.pending_meals;
    t.full_days += r.full_days;
    t.remainder_meals += r.remainder_meals;
    t.day_amount += r.day_amount ?? 0;
    t.remainder_amount += r.remainder_amount ?? 0;
    t.amount += r.amount ?? 0;
    if (!r.has_price) t.unpriced_meals += r.meals;
    t.days += 1;
    if (!t.first_date || r.order_date < t.first_date) t.first_date = r.order_date;
    if (!t.last_date || r.order_date > t.last_date) t.last_date = r.order_date;
    return t;
};
const money = (t: BillTotal): BillTotal => ({
    ...t, day_amount: roundUpMoney(t.day_amount), remainder_amount: roundUpMoney(t.remainder_amount), amount: roundUpMoney(t.amount),
});

/** แยกตามประเภท × สัญญา (ใบเบิกอ้างสัญญาทีละฉบับ) */
export const byContract = (rows: DayTypeBill[]) => {
    const m = new Map<string, BillTotal & Pick<DayTypeBill, 'food_type_id' | 'food_type_name' | 'food_type_price_id' | 'price_per_day' | 'meals_per_day' | 'price_per_meal' | 'effective_from' | 'effective_to' | 'contract_note' | 'has_price' | 'vendor_id' | 'vendor_name'>>();
    for (const r of rows) {
        const key = `${r.food_type_id}|${r.food_type_price_id ?? 'none'}`;
        const cur = m.get(key) ?? {
            ...emptyTotal(), food_type_id: r.food_type_id, food_type_name: r.food_type_name, food_type_price_id: r.food_type_price_id,
            price_per_day: r.price_per_day, meals_per_day: r.meals_per_day, price_per_meal: r.price_per_meal,
            effective_from: r.effective_from, effective_to: r.effective_to, contract_note: r.contract_note, has_price: r.has_price,
            vendor_id: r.vendor_id, vendor_name: r.vendor_name,
        };
        m.set(key, addTo(cur, r) as typeof cur);
    }
    return [...m.values()].map(v => ({ ...v, ...money(v) }))
        .sort((a, b) => a.food_type_id - b.food_type_id || String(a.effective_from).localeCompare(String(b.effective_from)));
};

/** สรุปรายวัน: แต่ละวัน แยกประเภท + รวมของวัน */
export const byDay = (rows: DayTypeBill[]) => {
    const m = new Map<string, { order_date: string; types: DayTypeBill[]; total: BillTotal }>();
    for (const r of rows) {
        const cur = m.get(r.order_date) ?? { order_date: r.order_date, types: [], total: emptyTotal() };
        cur.types.push(r);
        addTo(cur.total, r);
        m.set(r.order_date, cur);
    }
    return [...m.values()].map(d => ({ ...d, total: { ...money(d.total), days: 1 } }));
};

/** สรุปรายเดือน: เดือน × ประเภท (เงิน = ผลรวมรายวัน) */
export const byMonth = (rows: DayTypeBill[]) => {
    const m = new Map<string, { month: string; types: Map<number, BillTotal & { food_type_id: number; food_type_name: string }>; total: BillTotal }>();
    for (const r of rows) {
        const month = r.order_date.slice(0, 7);
        const cur = m.get(month) ?? { month, types: new Map(), total: emptyTotal() };
        const t = cur.types.get(r.food_type_id) ?? { ...emptyTotal(), food_type_id: r.food_type_id, food_type_name: r.food_type_name };
        cur.types.set(r.food_type_id, addTo(t, r) as typeof t);
        addTo(cur.total, r);
        m.set(month, cur);
    }
    return [...m.values()].map(x => ({
        month: x.month,
        types: [...x.types.values()].map(t => ({ ...t, ...money(t) })).sort((a, b) => a.food_type_id - b.food_type_id),
        total: { ...money(x.total), days: new Set(rows.filter(r => r.order_date.startsWith(x.month)).map(r => r.order_date)).size },
    }));
};

/** รวมทั้งช่วง */
export const grandTotal = (rows: DayTypeBill[]) => ({
    ...money(rows.reduce((t, r) => addTo(t, r), emptyTotal())),
    days: new Set(rows.map(r => r.order_date)).size,
});

/** มื้อรายตึก × ประเภท (นับมื้อ ไม่ใช่เงิน — เงินคิดรวมทุกหอรายวัน ถ้าแยกคิดรายหอ เศษจะปัดแยกกันแล้วไม่เท่ายอดจริง) */
export interface WardMeals { ward: string; ward_name: string; order_date: string; food_type_id: number; food_type_name: string; meals: number; pending_meals: number }

/**
 * vendor ระบุ = ของบริษัท: เฉพาะประเภทที่ผูกไว้ และเฉพาะวันที่สัญญาของบริษัทครอบคลุม (ช่วงเดียวกับยอดเงิน)
 * ไม่มี HN/AN/ชื่อผู้ป่วย — นับรวมระดับหอเท่านั้น
 */
export const wardMeals = async (date1: string, date2: string, vendor?: { vendor_id: number; food_type_ids: number[] }): Promise<WardMeals[]> => {
    if (vendor && vendor.food_type_ids.length === 0) return [];
    const rows = await nurse`
        SELECT fo.ward, COALESCE(w.ward_name, 'ไม่ระบุหอผู้ป่วย') AS ward_name, TO_CHAR(fo.order_date, 'YYYY-MM-DD') AS order_date
             , fi.food_type_id, ft.food_type_name
             , COUNT(*) FILTER (WHERE fo.recieve_order_status = 'Y')::int              AS meals
             , COUNT(*) FILTER (WHERE fo.recieve_order_status IS DISTINCT FROM 'Y')::int AS pending_meals
        FROM food_orders fo
        JOIN food_items fi      ON fi.food_item_id = fo.food_item_id
        LEFT JOIN food_types ft ON ft.food_type_id = fi.food_type_id
        LEFT JOIN ward w        ON w.his_code = fo.ward
        WHERE fo.order_date BETWEEN ${date1} AND ${date2}
          AND fo.cancelled_at IS NULL
          AND fi.food_type_id <> ${NPO_FOOD_TYPE_ID}
          ${vendor ? nurse`
          AND fi.food_type_id IN ${nurse(vendor.food_type_ids)}
          AND EXISTS (
              SELECT 1 FROM food_type_prices fp
              WHERE fp.vendor_id = ${vendor.vendor_id} AND fp.food_type_id = fi.food_type_id
                AND fp.effective_from <= fo.order_date
                AND (fp.effective_to IS NULL OR fp.effective_to >= fo.order_date))` : nurse``}
        -- แยกรายวันด้วย ให้รายงานตามตึก (PDF) แจกแจงทีละวันได้ หน้าจอรวมเองเมื่อแสดงทั้งช่วง
        GROUP BY fo.ward, w.ward_name, fo.order_date, fi.food_type_id, ft.food_type_name
        ORDER BY ward_name, fo.order_date, fi.food_type_id`;
    return rows.map(r => ({
        ward: String(r.ward ?? ''),
        ward_name: String(sanitizeHTML(r.ward_name) ?? ''),
        order_date: String(r.order_date),
        food_type_id: Number(r.food_type_id),
        food_type_name: String(sanitizeHTML(r.food_type_name ?? '') ?? '') || 'ไม่ระบุประเภท',
        meals: Number(r.meals),
        pending_meals: Number(r.pending_meals),
    }));
};

/* ------------------------------------------------------------------------------------------------
 * ค่าของว่างผู้บริจาคโลหิต (และประเภทอื่นที่ food_types.billing_unit = 'set')
 *
 * อยู่ในสัญญาเดียวกับอาหาร แต่ไม่ใช้กติกาสั่งอาหาร: จำนวนชุดที่ใช้ × ราคาต่อชุดตามสัญญา = ยอดเงิน
 * ราคาต่อชุด = food_type_prices.price_per_day ของประเภทนั้น (meals_per_day = 1) ที่มีผล ณ วันที่ใช้
 * จำนวนชุดมาจาก blood_snack_usage ที่นักเทคนิคการแพทย์ลงรายวัน (ไม่นับแถวที่ยกเลิก)
 * ------------------------------------------------------------------------------------------------ */

export interface SnackDayBill {
    use_date: string;
    food_type_id: number;
    food_type_name: string;
    quantity: number;
    food_type_price_id: number | null;
    price_per_set: number | null;
    amount: number | null;
    has_price: boolean;
    effective_from: string | null;
    effective_to: string | null;
    contract_note: string | null;
    vendor_id: number | null;
    vendor_name: string | null;
}

/** ยังไม่ได้รัน SQL (ไม่มีตาราง/คอลัมน์) = ยังไม่มีค่าของว่าง ไม่ใช่ error ของหน้าคิดเงิน */
const missingSchema = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code ?? ''));

/**
 * ยอดรายวัน (ชุด) พร้อมราคาตามสัญญา
 * vendor ระบุ = เฉพาะวันที่สัญญาค่าของว่างของบริษัทนั้นครอบคลุม
 * ไม่ดู vendor_food_types เพราะของว่างไม่ใช่ประเภทอาหารที่ครัวต้องทำตามใบสั่ง ผูกกับบริษัทผ่านสัญญาอย่างเดียว
 */
export const snackBills = async (date1: string, date2: string, vendor?: { vendor_id: number }): Promise<SnackDayBill[]> => {
    try {
        const rows = await nurse`
            WITH daily AS (
                SELECT u.use_date, u.food_type_id, SUM(u.quantity)::int AS quantity
                FROM blood_snack_usage u
                WHERE u.use_date BETWEEN ${date1} AND ${date2}
                  AND u.cancelled_at IS NULL
                GROUP BY 1, 2
            )
            SELECT TO_CHAR(d.use_date, 'YYYY-MM-DD') AS use_date, d.food_type_id, ft.food_type_name, d.quantity
                 , p.food_type_price_id, p.price_per_day, p.vendor_id, p.contract_note
                 , TO_CHAR(p.effective_from, 'YYYY-MM-DD') AS effective_from
                 , TO_CHAR(p.effective_to,   'YYYY-MM-DD') AS effective_to
                 , v.vendor_name
            FROM daily d
            JOIN food_types ft ON ft.food_type_id = d.food_type_id
            LEFT JOIN LATERAL (
                SELECT fp.food_type_price_id, fp.price_per_day, fp.vendor_id, fp.effective_from, fp.effective_to, fp.contract_note
                FROM food_type_prices fp
                WHERE fp.food_type_id = d.food_type_id
                  ${vendor ? nurse`AND fp.vendor_id = ${vendor.vendor_id}` : nurse``}
                  AND fp.effective_from <= d.use_date
                  AND (fp.effective_to IS NULL OR fp.effective_to >= d.use_date)
                ORDER BY fp.effective_from DESC
                LIMIT 1
            ) p ON TRUE
            LEFT JOIN vendors v ON v.vendor_id = p.vendor_id
            ${vendor ? nurse`WHERE p.food_type_price_id IS NOT NULL` : nurse``}
            ORDER BY d.use_date, d.food_type_id`;
        return rows.map(r => {
            const qty = Number(r.quantity);
            const price = r.price_per_day === null ? null : Number(r.price_per_day);
            return {
                use_date: String(r.use_date),
                food_type_id: Number(r.food_type_id),
                food_type_name: String(sanitizeHTML(r.food_type_name ?? '') ?? ''),
                quantity: qty,
                food_type_price_id: r.food_type_price_id === null ? null : Number(r.food_type_price_id),
                price_per_set: price,
                amount: price === null ? null : roundUpMoney(qty * price),
                has_price: price !== null,
                effective_from: r.effective_from ?? null,
                effective_to: r.effective_to ?? null,
                contract_note: r.contract_note ? String(sanitizeHTML(r.contract_note)) : null,
                vendor_id: r.vendor_id === null ? null : Number(r.vendor_id),
                vendor_name: r.vendor_name ? String(sanitizeHTML(r.vendor_name)) : null,
            };
        });
    } catch (e) {
        if (missingSchema(e)) return [];
        throw e;
    }
};

/** รวมตามประเภท × สัญญา: จำนวนชุดรวม × ราคาต่อชุด = ยอดเงิน */
export const snackByContract = (rows: SnackDayBill[]) => {
    const m = new Map<string, Omit<SnackDayBill, 'use_date'> & { days: number; first_date: string; last_date: string }>();
    for (const r of rows) {
        const key = `${r.food_type_id}|${r.food_type_price_id ?? 'none'}`;
        const cur = m.get(key);
        if (!cur) { m.set(key, { ...r, days: 1, first_date: r.use_date, last_date: r.use_date }); continue; }
        cur.quantity += r.quantity;
        cur.days += 1;
        if (r.use_date < cur.first_date) cur.first_date = r.use_date;
        if (r.use_date > cur.last_date) cur.last_date = r.use_date;
    }
    return [...m.values()].map(c => ({ ...c, amount: c.price_per_set === null ? null : roundUpMoney(c.quantity * c.price_per_set) }))
        .sort((a, b) => a.food_type_id - b.food_type_id || String(a.effective_from).localeCompare(String(b.effective_from)));
};

/** ผลรวมค่าของว่างทั้งช่วง */
export const snackTotal = (contracts: ReturnType<typeof snackByContract>) => ({
    quantity: contracts.reduce((a, c) => a + c.quantity, 0),
    amount: roundUpMoney(contracts.reduce((a, c) => a + (c.amount ?? 0), 0)),
    unpriced_quantity: contracts.filter(c => !c.has_price).reduce((a, c) => a + c.quantity, 0),
});

/** ประเภทที่คิดเป็นชุด (ไม่ใช่อาหารสั่งรายมื้อ) — ยังไม่รัน SQL = ไม่มี */
export const setTypeIds = async (): Promise<number[]> => {
    try {
        const rows = await nurse`SELECT food_type_id FROM food_types WHERE billing_unit = 'set'`;
        return rows.map(r => Number(r.food_type_id));
    } catch (e) {
        if (missingSchema(e)) return [];
        throw e;
    }
};
