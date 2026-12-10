import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { resolveGroups } from '../utils/userGroup';
import { roundUpMoney } from '../utils/money';

/**
 * ค่าของว่างผู้บริจาคโลหิต — นักเทคนิคการแพทย์งานบริจาคโลหิตลงจำนวนชุดที่ใช้แต่ละวัน
 *
 * ยอดนี้เข้าใบเบิกค่าอาหารตามสัญญา (จำนวนชุด × ราคาต่อชุด) ที่หน้ายอดเงินที่ต้องจ่ายบริษัท
 * จึงไม่ลบแถว: ยกเลิกด้วยเหตุผล และเก็บชื่อผู้บันทึก/ผู้แก้ไขทุกครั้ง
 *
 * สิทธิ์: บันทึก/แก้ไข/ยกเลิก = กลุ่มเทคนิคการแพทย์หรือแอดมิน (ตรวจที่เซิร์ฟเวอร์ทุกครั้ง)
 *         ดูรายการ = เจ้าหน้าที่ทุกคน (ไม่มีข้อมูลผู้บริจาค มีแต่จำนวนชุด)
 */

const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
/** ผู้ใช้ทั่วไปแก้ย้อนหลังได้ไม่เกินนี้ (ยอดเก่ากว่านี้น่าจะเบิกเงินไปแล้ว) — แอดมินแก้ได้เสมอ */
const BACKDATE_DAYS = 62;
const MAX_TEXT = 200;

const missingSchema = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code ?? ''));
const NOT_READY = { success: false, message: 'ยังไม่ได้ติดตั้งตารางค่าของว่างผู้บริจาคโลหิต (ต้องรัน sql/2026-12-10_blood_donor_snack.sql)' };

const access = async (user: unknown) => {
    const info = await resolveGroups(user);
    const canRecord = !!info && (info.groups.includes('lab') || info.isAdmin);
    return { info, canRecord, isAdmin: !!info?.isAdmin };
};

const cleanText = (v: unknown) => {
    const s = String(v ?? '').trim().slice(0, MAX_TEXT);
    return s ? s : null;
};

/** ประเภทที่คิดเป็นชุด + ราคาต่อชุดที่มีผล ณ วันอ้างอิง */
const snackTypes = async (asOf: string) => nurse`
    SELECT ft.food_type_id, ft.food_type_name, ft.is_active
         , p.price_per_day AS price_per_set, v.vendor_name, p.contract_note
         , TO_CHAR(p.effective_from, 'YYYY-MM-DD') AS effective_from
         , TO_CHAR(p.effective_to, 'YYYY-MM-DD')   AS effective_to
    FROM food_types ft
    LEFT JOIN LATERAL (
        SELECT fp.price_per_day, fp.vendor_id, fp.contract_note, fp.effective_from, fp.effective_to
        FROM food_type_prices fp
        WHERE fp.food_type_id = ft.food_type_id
          AND fp.effective_from <= ${asOf}
          AND (fp.effective_to IS NULL OR fp.effective_to >= ${asOf})
        ORDER BY fp.effective_from DESC LIMIT 1
    ) p ON TRUE
    LEFT JOIN vendors v ON v.vendor_id = p.vendor_id
    WHERE ft.billing_unit = 'set'
    ORDER BY ft.food_type_id`;

/** รายการที่บันทึกในช่วงวันที่ (รวมที่ยกเลิก เพื่อให้เห็นประวัติ) + ประเภท/ราคา + สิทธิ์ */
export const listBloodSnack = async ({ query, set, user }: { query: { date1?: string; date2?: string }; set: any; user?: unknown }) => {
    const date1 = String(query?.date1 ?? '');
    const date2 = String(query?.date2 ?? '');
    if (!isDate(date1) || !isDate(date2) || date2 < date1) {
        set.status = 400;
        return { success: false, message: 'ช่วงวันที่ไม่ถูกต้อง' };
    }
    if (daysBetween(date1, date2) > 366) {
        set.status = 400;
        return { success: false, message: 'เลือกช่วงวันที่ได้ไม่เกิน 366 วัน' };
    }
    const { canRecord, isAdmin } = await access(user);
    try {
        const [types, rows] = await Promise.all([
            snackTypes(todayStr()),
            nurse`
                SELECT u.usage_id, TO_CHAR(u.use_date, 'YYYY-MM-DD') AS use_date, u.food_type_id, ft.food_type_name
                     , u.quantity, u.place, u.note
                     , u.created_by_name, TO_CHAR(u.created_at, 'YYYY-MM-DD HH24:MI') AS created_at
                     , u.updated_by_name, TO_CHAR(u.updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
                     , TO_CHAR(u.cancelled_at, 'YYYY-MM-DD HH24:MI') AS cancelled_at, u.cancelled_by_name, u.cancel_reason
                     , p.price_per_day AS price_per_set
                FROM blood_snack_usage u
                JOIN food_types ft ON ft.food_type_id = u.food_type_id
                LEFT JOIN LATERAL (
                    SELECT fp.price_per_day FROM food_type_prices fp
                    WHERE fp.food_type_id = u.food_type_id
                      AND fp.effective_from <= u.use_date
                      AND (fp.effective_to IS NULL OR fp.effective_to >= u.use_date)
                    ORDER BY fp.effective_from DESC LIMIT 1
                ) p ON TRUE
                WHERE u.use_date BETWEEN ${date1} AND ${date2}
                ORDER BY u.use_date DESC, u.usage_id DESC`,
        ]);
        const s = (v: unknown) => (v ? String(sanitizeHTML(String(v))) : null);
        return {
            success: true,
            data: {
                can_record: canRecord,
                is_admin: isAdmin,
                backdate_days: BACKDATE_DAYS,
                types: types.map(t => ({
                    food_type_id: Number(t.food_type_id),
                    food_type_name: s(t.food_type_name) ?? '',
                    is_active: !!t.is_active,
                    price_per_set: t.price_per_set === null ? null : Number(t.price_per_set),
                    vendor_name: s(t.vendor_name),
                    contract_note: s(t.contract_note),
                    effective_from: t.effective_from ?? null,
                    effective_to: t.effective_to ?? null,
                })),
                rows: rows.map(r => {
                    const price = r.price_per_set === null ? null : Number(r.price_per_set);
                    return {
                        usage_id: Number(r.usage_id),
                        use_date: String(r.use_date),
                        food_type_id: Number(r.food_type_id),
                        food_type_name: s(r.food_type_name) ?? '',
                        quantity: Number(r.quantity),
                        place: s(r.place),
                        note: s(r.note),
                        created_by_name: s(r.created_by_name),
                        created_at: r.created_at,
                        updated_by_name: s(r.updated_by_name),
                        updated_at: r.updated_at ?? null,
                        cancelled_at: r.cancelled_at ?? null,
                        cancelled_by_name: s(r.cancelled_by_name),
                        cancel_reason: s(r.cancel_reason),
                        price_per_set: price,
                        amount: price === null ? null : roundUpMoney(Number(r.quantity) * price),
                    };
                }),
            },
        };
    } catch (e) {
        if (missingSchema(e)) { set.status = 503; return NOT_READY; }
        console.error('List blood snack error:', e);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

interface SaveBody { usage_id?: number | null; food_type_id: number; use_date: string; quantity: number; place?: string | null; note?: string | null }

/** เพิ่ม (ไม่ส่ง usage_id) หรือแก้ไข (ส่ง usage_id) */
export const saveBloodSnack = async ({ body, set, user }: { body: SaveBody; set: any; user?: unknown }) => {
    const { info, canRecord, isAdmin } = await access(user);
    if (!info || !canRecord) {
        set.status = 403;
        return { success: false, message: 'เฉพาะกลุ่มงานเทคนิคการแพทย์หรือผู้ดูแลระบบเท่านั้นที่บันทึกค่าของว่างได้' };
    }
    const typeId = Number(body?.food_type_id);
    const qty = Number(body?.quantity);
    const date = String(body?.use_date ?? '');
    const editId = body?.usage_id ? Number(body.usage_id) : null;
    if (!Number.isInteger(typeId) || typeId <= 0) { set.status = 400; return { success: false, message: 'กรุณาเลือกรายการของว่าง' }; }
    if (!Number.isInteger(qty) || qty < 1 || qty > 5000) { set.status = 400; return { success: false, message: 'จำนวนชุดต้องเป็นจำนวนเต็ม 1 – 5,000' }; }
    if (!isDate(date)) { set.status = 400; return { success: false, message: 'กรุณาระบุวันที่ใช้ในรูปแบบ YYYY-MM-DD' }; }
    const today = todayStr();
    if (date > today) { set.status = 400; return { success: false, message: 'บันทึกล่วงหน้าไม่ได้ ลงได้เฉพาะวันที่ใช้ไปแล้ว' }; }
    if (!isAdmin && daysBetween(date, today) > BACKDATE_DAYS) {
        set.status = 400;
        return { success: false, message: `บันทึก/แก้ไขย้อนหลังได้ไม่เกิน ${BACKDATE_DAYS} วัน (ยอดเก่ากว่านี้อาจเบิกเงินไปแล้ว) ติดต่อผู้ดูแลระบบ` };
    }
    if (editId !== null && (!Number.isInteger(editId) || editId <= 0)) { set.status = 400; return { success: false, message: 'ไม่พบรายการที่ต้องการแก้ไข' }; }
    const place = cleanText(body?.place);
    const note = cleanText(body?.note);

    try {
        const type = await nurse`SELECT 1 FROM food_types WHERE food_type_id = ${typeId} AND billing_unit = 'set' LIMIT 1`;
        if (type.length === 0) { set.status = 400; return { success: false, message: 'รายการนี้ไม่ใช่ของว่างที่คิดเป็นชุด' }; }

        if (editId === null) {
            const [row] = await nurse`
                INSERT INTO blood_snack_usage (food_type_id, use_date, quantity, place, note, created_by, created_by_name)
                VALUES (${typeId}, ${date}, ${qty}, ${place}, ${note}, ${info.username}, ${info.fullname})
                RETURNING usage_id`;
            return { success: true, message: 'บันทึกแล้ว', data: { usage_id: Number(row.usage_id) } };
        }

        const [cur] = await nurse`SELECT TO_CHAR(use_date, 'YYYY-MM-DD') AS use_date, cancelled_at FROM blood_snack_usage WHERE usage_id = ${editId}`;
        if (!cur) { set.status = 404; return { success: false, message: 'ไม่พบรายการที่ต้องการแก้ไข' }; }
        if (cur.cancelled_at) { set.status = 409; return { success: false, message: 'รายการนี้ถูกยกเลิกแล้ว แก้ไขไม่ได้' }; }
        // ย้ายรายการเก่าเกินกำหนดมาเป็นวันใหม่ก็ไม่ได้ — กันแก้ยอดที่เบิกไปแล้ว
        if (!isAdmin && daysBetween(String(cur.use_date), today) > BACKDATE_DAYS) {
            set.status = 400;
            return { success: false, message: `รายการเก่ากว่า ${BACKDATE_DAYS} วัน แก้ไขไม่ได้ ติดต่อผู้ดูแลระบบ` };
        }
        await nurse`
            UPDATE blood_snack_usage
            SET food_type_id = ${typeId}, use_date = ${date}, quantity = ${qty}, place = ${place}, note = ${note},
                updated_by = ${info.username}, updated_by_name = ${info.fullname}, updated_at = now()
            WHERE usage_id = ${editId} AND cancelled_at IS NULL`;
        return { success: true, message: 'แก้ไขแล้ว', data: { usage_id: editId } };
    } catch (e) {
        if (missingSchema(e)) { set.status = 503; return NOT_READY; }
        console.error('Save blood snack error:', e);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/** ยกเลิก (ไม่ลบแถว) ต้องมีเหตุผล */
export const cancelBloodSnack = async ({ body, set, user }: { body: { usage_id: number; reason: string }; set: any; user?: unknown }) => {
    const { info, canRecord, isAdmin } = await access(user);
    if (!info || !canRecord) {
        set.status = 403;
        return { success: false, message: 'เฉพาะกลุ่มงานเทคนิคการแพทย์หรือผู้ดูแลระบบเท่านั้นที่ยกเลิกรายการได้' };
    }
    const id = Number(body?.usage_id);
    const reason = cleanText(body?.reason);
    if (!Number.isInteger(id) || id <= 0) { set.status = 400; return { success: false, message: 'ไม่พบรายการที่ต้องการยกเลิก' }; }
    if (!reason) { set.status = 400; return { success: false, message: 'กรุณาระบุเหตุผลที่ยกเลิก' }; }
    try {
        const [cur] = await nurse`SELECT TO_CHAR(use_date, 'YYYY-MM-DD') AS use_date, cancelled_at FROM blood_snack_usage WHERE usage_id = ${id}`;
        if (!cur) { set.status = 404; return { success: false, message: 'ไม่พบรายการที่ต้องการยกเลิก' }; }
        if (cur.cancelled_at) return { success: true, message: 'รายการนี้ถูกยกเลิกไปแล้ว' };
        if (!isAdmin && daysBetween(String(cur.use_date), todayStr()) > BACKDATE_DAYS) {
            set.status = 400;
            return { success: false, message: `รายการเก่ากว่า ${BACKDATE_DAYS} วัน ยกเลิกไม่ได้ ติดต่อผู้ดูแลระบบ` };
        }
        await nurse`
            UPDATE blood_snack_usage
            SET cancelled_at = now(), cancelled_by = ${info.username}, cancelled_by_name = ${info.fullname}, cancel_reason = ${reason}
            WHERE usage_id = ${id} AND cancelled_at IS NULL`;
        return { success: true, message: 'ยกเลิกแล้ว' };
    } catch (e) {
        if (missingSchema(e)) { set.status = 503; return NOT_READY; }
        console.error('Cancel blood snack error:', e);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
