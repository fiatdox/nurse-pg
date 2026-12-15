import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { wardGroupOf } from '../utils/wardGroup';
import { resolveActor } from '../utils/nursingRecord';

/**
 * จัดเวรจากหน้า FTE ทีละช่อง
 *
 * ช่องหนึ่งในตาราง FTE = วัน x เวร x ตำแหน่ง x ชนิด (ปกติ / OT 8 / OT 4)
 * กดช่องแล้วเลือกคนลงได้ตรงนั้น ตัวเลขสรุปคิดใหม่จากตารางเวรจริงเสมอ
 * ข้อมูลเขียนลง nurse_shift_assignments ตารางเดียวกับหน้าจัดเวร สองหน้าจึงเห็นตรงกัน
 *
 * ไม่ใช้ POST /nurse-schedules เพราะตัวนั้นรับ "เวรทั้งวันของคนหนึ่ง"
 * และลบเวรอื่นของวันนั้นที่ไม่ได้ส่งมา ถ้าส่งแค่ช่องเดียวไป เวรอื่นของคนนั้นจะหาย
 */

const POSITIONS = ['RN', 'TN', 'PN'] as const;
type Position = typeof POSITIONS[number];

const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const unitCodes = async (ward: string) => (await wardGroupOf(ward))?.codes ?? [ward];
const baseOf = (code: string) => code.split('_')[0];

/** รหัสเวรต้องเป็นเวรจริง (ไม่ใช่ OFF) ที่มีอยู่ใน nurse_shift_types */
const shiftTypeOf = async (code: string) => {
    const [row] = await nurse`
        SELECT nurse_shift_type_id, code, admission_change_shift_type_id
        FROM nurse_shift_types WHERE code = ${code}`;
    return row && Number(row.admission_change_shift_type_id) > 0 ? row : null;
};

/** เจ้าหน้าที่ของหน่วยในตำแหน่งนั้น ที่ยังใช้งานอยู่ */
const candidatesOf = (codes: string[], position: Position) => nurse`
    SELECT DISTINCT s.staff_id, s.fullname
    FROM ward_staffs ws
    JOIN staffs s          ON s.staff_id = ws.staff_id
    JOIN staff_position sp ON sp.staff_position_id = s.staff_position_id
    WHERE ws.ward IN ${nurse(codes)} AND s.is_active = 'Y' AND sp.code = ${position}`;

export const getFteCell = async ({ body, set }: { body: { ward: string; date: string; position: string }; set: any }) => {
    const { ward, date, position } = body ?? ({} as any);
    if (!ward || !isDate(date) || !POSITIONS.includes(position as Position)) {
        set.status = 400;
        return { success: false, message: 'ข้อมูลไม่ครบ (ward, date, position)' };
    }
    try {
        const codes = await unitCodes(ward);
        const staff = await candidatesOf(codes, position as Position);

        /* เวรทั้งวันของทุกคนในหน่วย — หน้าจอใช้บอกว่าใครลงเวรอะไรไว้แล้ว และเลือกคนที่ลงไว้แต่ย้ายออกจากหอไปแล้วออกได้ */
        const day = await nurse`
            SELECT sa.staff_id, s.fullname, sp.code AS position_code, sa.shift_code, sa.ward
            FROM nurse_shift_assignments sa
            JOIN staffs s               ON s.staff_id = sa.staff_id
            LEFT JOIN staff_position sp ON sp.staff_position_id = s.staff_position_id
            WHERE sa.ward IN ${nurse(codes)} AND sa.shift_date = ${date}`;

        /* คนเดียวกันอาจลงเวรไว้ที่หออื่นนอกหน่วยในวันเดียวกัน — บอกไว้ให้เห็นก่อนจัดซ้อน */
        const ids = staff.map(s => s.staff_id);
        const elsewhere = ids.length === 0 ? [] : await nurse`
            SELECT sa.staff_id, sa.shift_code, COALESCE(w.ward_name, sa.ward) AS ward_name
            FROM nurse_shift_assignments sa
            LEFT JOIN ward w ON w.his_code = sa.ward
            WHERE sa.staff_id IN ${nurse(ids)} AND sa.shift_date = ${date}
              AND sa.ward NOT IN ${nurse(codes)}`;

        return {
            success: true,
            data: {
                staff: staff.map(s => ({ staff_id: s.staff_id, fullname: sanitizeHTML(s.fullname ?? '') })),
                day: day.map(d => ({
                    staff_id: d.staff_id, fullname: sanitizeHTML(d.fullname ?? ''),
                    position_code: d.position_code, shift_code: d.shift_code,
                })),
                elsewhere: elsewhere.map(e => ({ staff_id: e.staff_id, shift_code: e.shift_code, ward_name: sanitizeHTML(e.ward_name ?? '') })),
            },
        };
    } catch (error) {
        console.error('getFteCell error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/**
 * กำหนดรายชื่อคนในช่องหนึ่งให้ตรงกับที่ส่งมา
 *
 * - คนที่อยู่ในช่องแต่ไม่ได้ส่งมา = เอาออกจากเวรนั้น
 * - คนที่เพิ่มเข้ามาแล้วมีเวรเดียวกันชนิดอื่นอยู่ (เช่นลงเช้าปกติไว้ แล้วมาเลือกที่ช่องเช้า OT)
 *   = ย้ายชนิด ไม่ใช่ลงซ้อน เพราะคนเดียวขึ้นเวรเช้าได้ครั้งเดียว — กติกาเดียวกับหน้าจัดเวร
 * - OFF ของวันนั้นถูกลบเมื่อได้รับเวรจริง
 */
export const setFteCell = async (
    { body, set, user }: { body: { ward: string; date: string; shift_code: string; position: string; staff_ids: number[] }; set: any; user?: unknown },
) => {
    const { ward, date, shift_code, position, staff_ids } = body ?? ({} as any);
    if (!ward || !isDate(date) || !POSITIONS.includes(position as Position) || !Array.isArray(staff_ids)) {
        set.status = 400;
        return { success: false, message: 'ข้อมูลไม่ครบ' };
    }
    /* ผู้จัดเวรอ่านจาก token ฝั่งเซิร์ฟเวอร์ ไม่รับจาก client */
    const actorId = Number((await resolveActor(user))?.userId) || null;

    try {
        const type = await shiftTypeOf(String(shift_code));
        if (!type) {
            set.status = 400;
            return { success: false, message: 'ไม่พบรหัสเวรนี้' };
        }
        const codes = await unitCodes(ward);
        const allowed = new Set((await candidatesOf(codes, position as Position)).map(s => Number(s.staff_id)));
        const wanted = [...new Set(staff_ids.map(Number))];
        const stranger = wanted.filter(id => !allowed.has(id));

        const base = baseOf(type.code);
        const likeBase = `${base}\\_%`;
        let added = 0, moved = 0, removed = 0;

        await nurse.begin(async sql => {
            const current = await sql`
                SELECT sa.shift_assignment_id, sa.staff_id
                FROM nurse_shift_assignments sa
                JOIN staffs s          ON s.staff_id = sa.staff_id
                JOIN staff_position sp ON sp.staff_position_id = s.staff_position_id
                WHERE sa.ward IN ${sql(codes)} AND sa.shift_date = ${date}
                  AND sa.shift_code = ${type.code} AND sp.code = ${position}`;
            const have = new Set(current.map(r => Number(r.staff_id)));

            /* คนที่อยู่ในช่องอยู่แล้วแต่ไม่ได้อยู่ในรายชื่อหอ (ย้ายหอไปแล้ว) ยังคงไว้ได้ ไม่ถือว่าเป็นคนแปลกหน้า */
            const bad = stranger.filter(id => !have.has(id));
            if (bad.length > 0) throw new Error(`STRANGER:${bad.join(',')}`);

            const drop = current.filter(r => !wanted.includes(Number(r.staff_id))).map(r => r.shift_assignment_id);
            if (drop.length > 0) {
                await sql`DELETE FROM nurse_shift_assignments WHERE shift_assignment_id IN ${sql(drop)}`;
                removed = drop.length;
            }

            for (const id of wanted.filter(id => !have.has(id))) {
                await sql`
                    DELETE FROM nurse_shift_assignments
                    WHERE staff_id = ${id} AND shift_date = ${date} AND ward IN ${sql(codes)} AND shift_code = 'OFF'`;

                const same = await sql`
                    SELECT shift_assignment_id FROM nurse_shift_assignments
                    WHERE staff_id = ${id} AND shift_date = ${date} AND ward IN ${sql(codes)}
                      AND (shift_code = ${base} OR shift_code LIKE ${likeBase})
                    ORDER BY (ward = ${ward}) DESC, shift_assignment_id`;

                if (same.length > 0) {
                    await sql`
                        UPDATE nurse_shift_assignments SET
                            shift_code = ${type.code}, nurse_shift_type_id = ${type.nurse_shift_type_id},
                            updated_at = NOW(), updated_by = ${actorId}
                        WHERE shift_assignment_id = ${same[0].shift_assignment_id}`;
                    const extra = same.slice(1).map(r => r.shift_assignment_id);
                    if (extra.length > 0) await sql`DELETE FROM nurse_shift_assignments WHERE shift_assignment_id IN ${sql(extra)}`;
                    moved++;
                } else {
                    await sql`
                        INSERT INTO nurse_shift_assignments
                            (staff_id, shift_date, shift_code, ward, nurse_shift_type_id, created_at, created_by)
                        VALUES (${id}, ${date}, ${type.code}, ${ward}, ${type.nurse_shift_type_id}, NOW(), ${actorId})`;
                    added++;
                }
            }
        });

        return { success: true, data: { added, moved, removed } };
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('STRANGER:')) {
            set.status = 400;
            return { success: false, message: 'มีเจ้าหน้าที่ที่ไม่ได้อยู่ในหอนี้หรือตำแหน่งไม่ตรงกับช่อง' };
        }
        console.error('setFteCell error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
