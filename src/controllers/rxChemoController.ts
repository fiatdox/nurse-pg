import type { Context } from 'elysia';
import type { RowDataPacket } from 'mysql2';
import { nurse, his } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { isAdmin, readSetting } from './systemSettingsController';

/**
 * ใบสั่งยาจากงานเคมีบำบัด
 *
 * หอทั่วไปส่งใบได้เฉพาะผู้ป่วยที่นอนอยู่หอนั้น แต่งานเคมีบำบัดดูแลผู้ป่วยสองแบบ
 * - ผู้ป่วยนอก (day care) มาให้ยาแล้วกลับ มี VN ไม่มี AN
 * - ผู้ป่วยในที่นอนอยู่หอใดก็ได้ แล้วงานเคมีบำบัดเป็นคนส่งใบยาเคมีให้
 *
 * ค่าตั้ง (system_settings.rx_chemo) บอกว่าหอไหนในระบบคืองานเคมีบำบัด
 * และใช้แผนกไหนใน HOSxP ตรวจว่าผู้ป่วยนอกมารับบริการวันนี้จริง
 * ใบจากหอนั้นห้องยาเห็นป้าย "เคมีบำบัด" ในคิวเดิม ไม่แยกคิว
 *
 * ไม่ต้องเพิ่มคอลัมน์ในฐานข้อมูล ใบไหนเป็นเคมีบำบัดดูจากหอที่ส่ง
 */

export interface RxChemo {
    /** หอในระบบ (ward.ward) ที่เป็นงานเคมีบำบัด ว่าง = ยังไม่ได้ตั้ง ระบบทำงานแบบเดิมทุกหอ */
    ward: number | null;
    /** รหัสแผนกใน HOSxP (kskdepartment.depcode) ที่นับว่าเป็นการมารับบริการเคมีบำบัด */
    depcodes: string[];
}

const DEPCODE = /^[0-9A-Za-z]{1,10}$/;
const MAX_DEPCODES = 20;

export const rxChemo = async (): Promise<RxChemo> => {
    const v = await readSetting<{ ward?: unknown; depcodes?: unknown }>('rx_chemo', {});
    const ward = Number(v?.ward);
    const depcodes = Array.isArray(v?.depcodes)
        ? v.depcodes.map(d => String(d).trim()).filter(d => DEPCODE.test(d)).slice(0, MAX_DEPCODES)
        : [];
    return { ward: Number.isInteger(ward) && ward > 0 ? ward : null, depcodes };
};

/** ใบของหอนี้เป็นใบเคมีบำบัดไหม (ใช้ติดป้ายในคิวห้องยา) */
export const isChemoWard = (chemo: RxChemo, ward: unknown) =>
    chemo.ward !== null && Number(ward) === chemo.ward;

/**
 * การมารับบริการวันนี้ที่แผนกเคมีบำบัด ของแต่ละ HN
 *
 * ดูทั้งแผนกหลักของ visit (main_dep) และแผนกที่ผู้ป่วยอยู่ตอนนี้ (cur_dep)
 * ผู้ป่วยที่ลงทะเบียนที่ OPD อายุรกรรมแล้วส่งต่อมาห้องให้ยาเคมี จะมีแผนกเคมีบำบัดอยู่ที่ cur_dep
 * อ่านอย่างเดียว HIS ล่มให้ผู้เรียกตัดสินเอง (โยน error ออกไป)
 */
export const opdVisitsToday = async (hns: string[], depcodes: string[]) => {
    const out = new Map<string, { vn: string; department: string | null }>();
    if (hns.length === 0 || depcodes.length === 0) return out;
    const hm = hns.map(() => '?').join(', ');
    const dm = depcodes.map(() => '?').join(', ');
    const [rows] = await his.execute<RowDataPacket[]>(
        `SELECT o.hn, o.vn, k.department
         FROM ovst o
         LEFT JOIN kskdepartment k ON k.depcode = o.main_dep
         WHERE o.hn IN (${hm}) AND o.vstdate = CURDATE()
           AND (o.main_dep IN (${dm}) OR o.cur_dep IN (${dm}))
         ORDER BY o.vsttime DESC`,
        [...hns, ...depcodes, ...depcodes],
    );
    for (const r of rows) {
        const hn = String(r.hn ?? '');
        if (!hn || out.has(hn)) continue;
        out.set(hn, {
            vn: String(r.vn ?? ''),
            department: r.department ? (sanitizeHTML(String(r.department)) ?? '').trim() || null : null,
        });
    }
    return out;
};

/** HN ที่มารับบริการวันนี้ที่แผนกเคมีบำบัด ใช้เป็นรายชื่อให้พยาบาลกดเลือก */
export const opdHnsToday = async (depcodes: string[]): Promise<string[]> => {
    if (depcodes.length === 0) return [];
    const dm = depcodes.map(() => '?').join(', ');
    const [rows] = await his.execute<RowDataPacket[]>(
        `SELECT DISTINCT o.hn FROM ovst o
         WHERE o.vstdate = CURDATE() AND (o.main_dep IN (${dm}) OR o.cur_dep IN (${dm}))
         LIMIT 400`,
        [...depcodes, ...depcodes],
    );
    return rows.map(r => String(r.hn ?? '')).filter(Boolean);
};

/** ชื่อแผนกของรหัสที่เลือกไว้ HIS ล่มก็คืนรหัสเปล่า ๆ หน้าจอยังใช้งานได้ */
const departmentNames = async (depcodes: string[]) => {
    if (depcodes.length === 0) return [];
    try {
        const [rows] = await his.execute<RowDataPacket[]>(
            `SELECT depcode, department FROM kskdepartment WHERE depcode IN (${depcodes.map(() => '?').join(', ')})`,
            depcodes,
        );
        const name = new Map(rows.map(r => [String(r.depcode), (sanitizeHTML(String(r.department ?? '')) ?? '').trim()]));
        return depcodes.map(d => ({ depcode: d, department: name.get(d) ?? null }));
    } catch (error) {
        console.error('Department names error:', error);
        return depcodes.map(d => ({ depcode: d, department: null }));
    }
};

const wardName = async (ward: number | null) => {
    if (ward === null) return null;
    const rows = await nurse`SELECT ward_name FROM ward WHERE ward = ${ward} LIMIT 1`;
    return (rows[0]?.ward_name as string | undefined) ?? null;
};

// อ่านได้ทุกคน หน้าส่งใบสั่งยาต้องรู้ว่าหอที่เลือกเป็นงานเคมีบำบัดไหม
export const getRxChemoSetting = async ({ set, user }: Context & { user: any }) => {
    try {
        const chemo = await rxChemo();
        const rows = await nurse`
            SELECT updated_at, updated_by FROM system_settings WHERE key = 'rx_chemo' LIMIT 1
        `;
        const row = rows[0] as Record<string, unknown> | undefined;
        return {
            success: true,
            data: {
                ward: chemo.ward,
                ward_name: await wardName(chemo.ward),
                departments: await departmentNames(chemo.depcodes),
                updated_at: row?.updated_at ?? null,
                updated_by: row?.updated_by ?? null,
                can_manage: await isAdmin(user),
            },
        };
    } catch (error) {
        console.error('Get rx chemo setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

export const setRxChemoSetting = async ({ body, set, user }: Context & { user: any }) => {
    if (!(await isAdmin(user))) {
        set.status = 403;
        return { success: false, message: 'เฉพาะผู้ดูแลระบบเท่านั้นที่เปลี่ยนค่านี้ได้' };
    }
    const b = (body ?? {}) as { ward?: unknown; depcodes?: unknown };
    const ward = b.ward === null || b.ward === undefined ? null : Number(b.ward);
    if (ward !== null && !(Number.isInteger(ward) && ward > 0)) {
        set.status = 400;
        return { success: false, message: 'หอไม่ถูกต้อง' };
    }
    const depcodes = [...new Set((Array.isArray(b.depcodes) ? b.depcodes : []).map(d => String(d).trim()))];
    if (depcodes.length > MAX_DEPCODES || depcodes.some(d => !DEPCODE.test(d))) {
        set.status = 400;
        return { success: false, message: `รหัสแผนกไม่ถูกต้อง (ไม่เกิน ${MAX_DEPCODES} แผนก)` };
    }
    if (ward !== null) {
        const w = await nurse`SELECT 1 FROM ward WHERE ward = ${ward} AND is_active = 'Y' LIMIT 1`;
        if (w.length === 0) {
            set.status = 400;
            return { success: false, message: 'ไม่พบหอนี้ หรือหอถูกปิดใช้งานแล้ว' };
        }
        /* เปิดใช้โดยไม่มีแผนก = ผู้ป่วยนอกส่งไม่ได้เลย ซึ่งคือเหตุผลที่เปิดใช้ จึงบังคับให้เลือก */
        if (depcodes.length === 0) {
            set.status = 400;
            return { success: false, message: 'กรุณาเลือกแผนกใน HOSxP อย่างน้อยหนึ่งแผนก ใช้ตรวจผู้ป่วยนอกที่มาวันนี้' };
        }
    }
    const username = String((user as { username?: unknown })?.username ?? '');
    try {
        const saved = await nurse`
            INSERT INTO system_settings (key, value, description, updated_at, updated_by)
            VALUES ('rx_chemo', ${nurse.json({ ward, depcodes })},
                    'งานเคมีบำบัดส่งใบสั่งยา: หอที่เป็นงานเคมีบำบัด + แผนก HOSxP ที่ใช้ตรวจผู้ป่วยนอกที่มาวันนี้', ${new Date()}, ${username})
            ON CONFLICT (key) DO UPDATE
            SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
            RETURNING updated_at, updated_by
        `;
        const row = saved[0] as Record<string, unknown>;
        return {
            success: true,
            message: ward === null ? 'ปิดการส่งใบจากงานเคมีบำบัดแล้ว' : 'บันทึกแล้ว',
            data: {
                ward,
                ward_name: await wardName(ward),
                departments: await departmentNames(depcodes),
                updated_at: row.updated_at,
                updated_by: row.updated_by,
                can_manage: true,
            },
        };
    } catch (error) {
        console.error('Set rx chemo setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/** รายชื่อแผนกใน HOSxP ให้แอดมินเลือก ไม่ต้องจำรหัส (อ่านอย่างเดียว) */
export const listHisDepartments = async ({ set, user }: Context & { user: any }) => {
    if (!(await isAdmin(user))) {
        set.status = 403;
        return { success: false, message: 'เฉพาะผู้ดูแลระบบ' };
    }
    try {
        const [rows] = await his.execute<RowDataPacket[]>(
            `SELECT depcode, department FROM kskdepartment ORDER BY department`,
        );
        return {
            success: true,
            data: rows.map(r => ({
                depcode: String(r.depcode ?? ''),
                department: (sanitizeHTML(String(r.department ?? '')) ?? '').trim(),
            })).filter(r => DEPCODE.test(r.depcode)),
        };
    } catch (error) {
        console.error('List HIS departments error:', error);
        return { success: true, data: [], his_down: true };
    }
};
