/**
 * จอทีวีหน้าห้องผ่าตัด
 *
 * จอไม่ได้ล็อกอินด้วยบัญชีคน (token หมดอายุทุก 8 ชม. จอจะดับเอง และถ้ามีคนเดินมากดเครื่องได้สิทธิ์เต็มของบัญชีนั้น)
 * ใช้ "รหัสจอ" ที่ผู้ดูแลห้องผ่าตัดสร้างแทน: อ่านกระดานวันนี้ได้อย่างเดียว ไม่หมดอายุ ยกเลิกได้ทันที
 * เก็บเฉพาะแฮชของรหัส · ส่งรหัสทาง header X-Display-Key (หน้าจอเก็บไว้ใน # ของ URL ซึ่งไม่ถูกส่งถึง log ของเซิร์ฟเวอร์)
 *
 * ข้อมูลบนกระดานตัดให้เหลือเท่าที่จอสาธารณะควรเห็น: ไม่มี HN ไม่มีหมายเหตุ ชื่อผู้ป่วยเป็นชื่อย่อหรือไม่แสดงเลย
 */
import type { Context } from 'elysia';
import { nurse } from '../db';
import { access } from './orBookingController';
import { todayTH } from '../utils/orBooking';
import { sanitizeHTML } from '../utils/sanitize';
import { closeDisplaySockets } from '../orRealtime';
import { verifyStaffToken } from '../realtime';

type Row = Record<string, unknown>;
type Ctx = Context & { user: unknown };

const fail = (set: Context['set'], status: number, message: string) => { set.status = status; return { success: false, message }; };
const notReady = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code ?? ''));
const serverError = (set: Context['set'], where: string, e: unknown) => {
    if (notReady(e)) return fail(set, 503, 'จอห้องผ่าตัดยังไม่พร้อม (ยังไม่ได้สร้างตารางในฐานข้อมูล)');
    console.error(`OR display ${where}:`, e);
    return fail(set, 500, 'Internal Server Error');
};

export const hashKey = (key: string) => new Bun.CryptoHasher('sha256').update(key).digest('hex');
const newKey = () => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url');

export interface Display { id: number; name: string; show_patient: 'masked' | 'none' }
/** รหัสจอ → จอที่ยังใช้งานอยู่ (บันทึกเวลาที่เห็นล่าสุด ไว้ให้ผู้ดูแลรู้ว่าจอยังเปิดอยู่ไหม) */
export const displayByKey = async (key: string): Promise<Display | null> => {
    if (!key || key.length < 20 || key.length > 100) return null;
    const rows = await nurse`
        UPDATE or_displays SET last_seen_at = now()
        WHERE key_hash = ${hashKey(key)} AND is_active
        RETURNING id, name, show_patient`;
    return rows.length ? { id: Number(rows[0].id), name: String(rows[0].name), show_patient: rows[0].show_patient === 'none' ? 'none' : 'masked' } : null;
};

const PREFIX = /^(นางสาว|นาง|นาย|น\.ส\.|ด\.ช\.|ด\.ญ\.|เด็กชาย|เด็กหญิง|Mrs?\.?|Ms\.?|Miss)\s*/i;
/** ตัวแรกของคำ — ถ้าขึ้นต้นด้วยสระหน้า (เ แ โ ใ ไ) เอาพยัญชนะตามมาด้วย จะได้อ่านออก */
const head = (w: string) => { const c = [...w]; return /[\u0E40-\u0E44]/.test(c[0] ?? '') ? c.slice(0, 2).join('') : (c[0] ?? ''); };
/** "นายสมชาย ใจดี" → "ส*** ใ***" — ให้ญาติจำคนของตัวเองได้ แต่คนทั่วไปเดาชื่อเต็มไม่ได้ */
export const maskName = (name: string | null) => {
    const n = String(name ?? '').trim().replace(PREFIX, '');
    if (!n) return null;
    return n.split(/\s+/).slice(0, 2).map(w => `${head(w)}***`).join(' ');
};

/** กระดานวันนี้: ห้อง และเคสของวัน พร้อมทีม (ชื่อตามตำแหน่ง) */
const board = async (showPatient: 'masked' | 'none') => {
    const date = todayTH();
    const [rooms, rows, staff] = await Promise.all([
        nurse`SELECT id, name, floor, status, note FROM or_rooms WHERE is_active ORDER BY sort_order, name`,
        nurse`
            SELECT b.id, b.room_id, b.start_min, b.end_min, b.actual_in_min, b.actual_out_min, b.anes_type, b.staff_ids, b.patient_name,
                   c.name AS case_name, c.color
            FROM or_bookings b LEFT JOIN or_case_types c ON c.id = b.case_type_id
            WHERE b.op_date = ${date}::date AND NOT b.is_cancelled
            ORDER BY b.start_min`,
        nurse`SELECT id, name, role FROM or_staff`,
    ]);
    const who = new Map(staff.map(s => [Number(s.id), { name: String(s.name), role: String(s.role) }]));
    return {
        date,
        now_min: (() => { const d = new Date(Date.now() + 7 * 3600e3); return d.getUTCHours() * 60 + d.getUTCMinutes(); })(),
        rooms: rooms.map(r => ({ id: Number(r.id), name: String(r.name), floor: r.floor ? String(r.floor) : null, status: String(r.status), note: r.note ? String(r.note) : null })),
        cases: rows.map(b => {
            const team: Record<string, string[]> = {};
            for (const id of (b.staff_ids as number[] | null) ?? []) {
                const p = who.get(Number(id)); if (!p) continue;
                (team[p.role] ??= []).push(p.name);
            }
            return {
                id: Number(b.id), room_id: Number(b.room_id), start_min: Number(b.start_min), end_min: Number(b.end_min),
                actual_in_min: b.actual_in_min == null ? null : Number(b.actual_in_min),
                actual_out_min: b.actual_out_min == null ? null : Number(b.actual_out_min),
                anes_type: String(b.anes_type), case_name: b.case_name ? String(b.case_name) : '-', color: b.color ? String(b.color) : '#888',
                patient: showPatient === 'none' ? null : maskName(b.patient_name as string | null),
                team,
            };
        }),
    };
};

/**
 * GET /api/v1/or/board — จอ (X-Display-Key) หรือเจ้าหน้าที่ที่เข้าระบบจองได้ (ดูตัวอย่างจอ)
 * เจ้าหน้าที่ก็เห็นแบบชื่อย่อเหมือนจอจริง เพื่อให้ตัวอย่างตรงกับสิ่งที่หน้าห้องเห็น
 */
export const getBoard = async ({ headers, set }: Context) => {
    try {
        const key = String(headers['x-display-key'] ?? '');
        let show: 'masked' | 'none' = 'masked', name = 'ตัวอย่างจอ (เจ้าหน้าที่)';
        if (key) {
            const d = await displayByKey(key);
            if (!d) return fail(set, 401, 'รหัสจอไม่ถูกต้องหรือถูกยกเลิกแล้ว');
            show = d.show_patient; name = d.name;
        } else {
            /* เส้นทางนี้ไม่ผ่าน authMiddleware (จอไม่มี token) จึงตรวจ token เจ้าหน้าที่เอง — รับเฉพาะ typ = staff */
            const auth = String(headers['authorization'] ?? '');
            const username = auth.startsWith('Bearer ') ? await verifyStaffToken(auth.slice(7)) : null;
            if (!username) return fail(set, 401, 'ต้องใช้รหัสจอ หรือเข้าระบบด้วยบัญชีที่ใช้ระบบจองห้องผ่าตัดได้');
            const a = await access({ username });
            if (!a?.canBook) return fail(set, 403, 'บัญชีนี้ไม่มีสิทธิ์ใช้ระบบจองห้องผ่าตัด');
        }
        return { success: true, display: name, data: await board(show) };
    } catch (e) { return serverError(set, 'board', e); }
};

/* ---------- จัดการจอ (ผู้ดูแลห้องผ่าตัด / แอดมิน) ---------- */
export const listDisplays = async ({ set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canManage) return fail(set, 403, 'เฉพาะผู้ดูแลห้องผ่าตัดหรือแอดมิน');
    try {
        const rows = await nurse`
            SELECT id, name, show_patient, is_active, last_seen_at, created_at, created_by, revoked_at, revoked_by
            FROM or_displays ORDER BY is_active DESC, id DESC`;
        return { success: true, data: rows };
    } catch (e) { return serverError(set, 'list', e); }
};

/** สร้างจอ — คืนรหัสครั้งเดียว (เก็บแค่แฮช ดูย้อนหลังไม่ได้ ลืมก็สร้างใหม่แล้วยกเลิกอันเดิม) */
export const createDisplay = async ({ body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canManage) return fail(set, 403, 'เฉพาะผู้ดูแลห้องผ่าตัดหรือแอดมิน');
    const p = (body ?? {}) as Row;
    const name = (sanitizeHTML(String(p.name ?? '').trim()) ?? '').slice(0, 100);
    if (!name) return fail(set, 400, 'กรุณาตั้งชื่อจอ');
    const show = p.show_patient === 'none' ? 'none' : 'masked';
    try {
        const key = newKey();
        const rows = await nurse`
            INSERT INTO or_displays (name, key_hash, show_patient, created_by)
            VALUES (${name}, ${hashKey(key)}, ${show}, ${a.info.username}) RETURNING id`;
        return { success: true, data: { id: Number(rows[0].id), key } };
    } catch (e) { return serverError(set, 'create', e); }
};

export const revokeDisplay = async ({ params, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canManage) return fail(set, 403, 'เฉพาะผู้ดูแลห้องผ่าตัดหรือแอดมิน');
    const id = Number((params as Row).id);
    try {
        const rows = await nurse`
            UPDATE or_displays SET is_active = FALSE, revoked_at = now(), revoked_by = ${a.info.username}
            WHERE id = ${id} AND is_active RETURNING id`;
        if (!rows.length) return fail(set, 404, 'ไม่พบจอ หรือยกเลิกไปแล้ว');
        closeDisplaySockets(id);
        return { success: true, message: 'ยกเลิกรหัสจอแล้ว จอนั้นจะหยุดแสดงทันที' };
    } catch (e) { return serverError(set, 'revoke', e); }
};
