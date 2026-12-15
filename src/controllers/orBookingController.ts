/**
 * ระบบจองห้องผ่าตัด (OR booking)
 *
 * สิทธิ์ (ตรวจที่นี่ทุกเส้นทาง ไม่พึ่งการซ่อนเมนู):
 *  - ดูตาราง/จอง/ยกเลิก: กลุ่มงานพยาบาล · ผู้ดูแลห้องผ่าตัด (งานเฉพาะกิจ or_manager) · แอดมิน
 *  - ตั้งค่าห้อง อุปกรณ์ ประเภทเคส บุคลากร ทีม: or_manager · แอดมิน
 * ผู้ป่วยค้นจาก HIS แบบอ่านอย่างเดียว (ชื่อเก็บไว้ในการจองเพื่อไม่ต้องถาม HIS ทุกครั้งที่เปิดตาราง)
 */
import type { Context } from 'elysia';
import type { RowDataPacket } from 'mysql2/promise';
import { his, nurse } from '../db';
import { resolveGroups } from '../utils/userGroup';
import { tasksOf } from '../utils/specialTask';
import { sanitizeHTML } from '../utils/sanitize';
import { emitOrChanged } from '../orRealtime';
import {
    ANES_TYPES, DAY_END, DAY_START, ROLES, STEP, checkBooking, todayTH,
    type AnesType, type Block, type Booking, type CaseType, type Equipment, type Role, type Room, type Staff,
} from '../utils/orBooking';

type Row = Record<string, unknown>;
type Ctx = Context & { user: unknown };

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const clean = (v: unknown, max = 300) => (sanitizeHTML(String(v ?? '').trim()) ?? '').slice(0, max);
const intArr = (v: unknown) => (Array.isArray(v) ? v : []).map(Number).filter(n => Number.isInteger(n) && n > 0);
const fail = (set: Context['set'], status: number, message: string) => { set.status = status; return { success: false, message }; };
/** ยังไม่ได้รัน SQL ของระบบนี้ */
const notReady = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code ?? ''));
const serverError = (set: Context['set'], where: string, e: unknown) => {
    if (notReady(e)) return fail(set, 503, 'ระบบจองห้องผ่าตัดยังไม่พร้อม (ยังไม่ได้สร้างตารางในฐานข้อมูล)');
    console.error(`OR booking ${where}:`, e);
    return fail(set, 500, 'Internal Server Error');
};

export const access = async (user: unknown) => {
    const info = await resolveGroups(user);
    if (!info) return null;
    const manager = info.isAdmin || (await tasksOf(info.username)).includes('or_manager');
    return { info, canBook: manager || info.groups.includes('nursing'), canManage: manager };
};

/* ---------- โหลดข้อมูล ---------- */
const loadEquipment = async (): Promise<Equipment[]> =>
    (await nurse`SELECT id, name, shared, qty, turn_min FROM or_equipment WHERE is_active ORDER BY shared, name`)
        .map(r => ({ id: Number(r.id), name: String(r.name), shared: !!r.shared, qty: Number(r.qty), turn_min: Number(r.turn_min) }));
const loadRooms = async () =>
    (await nurse`SELECT id, name, floor, status, note, equipment_ids, sort_order, open_min, close_min FROM or_rooms WHERE is_active ORDER BY sort_order, name`)
        .map(r => ({ id: Number(r.id), name: String(r.name), floor: r.floor ? String(r.floor) : null, status: String(r.status), note: r.note ? String(r.note) : null, equipment_ids: intArr(r.equipment_ids), sort_order: Number(r.sort_order), open_min: Number(r.open_min), close_min: Number(r.close_min) }));
const loadCases = async () =>
    (await nurse`SELECT id, name, color, anes_default, required_equipment_ids, staff_req FROM or_case_types WHERE is_active ORDER BY name`)
        .map(r => ({ id: Number(r.id), name: String(r.name), color: String(r.color), anes_default: String(r.anes_default) as AnesType, required_equipment_ids: intArr(r.required_equipment_ids), staff_req: (r.staff_req ?? {}) as Partial<Record<Role, number>> }));
const loadStaff = async (from: string) => {
    const rows = await nurse`
        SELECT s.id, s.name, s.role, s.floor, s.shift_start, s.shift_end, s.username,
               COALESCE(array_agg(l.leave_date::text ORDER BY l.leave_date) FILTER (WHERE l.leave_date IS NOT NULL), '{}') AS leave
        FROM or_staff s LEFT JOIN or_staff_leave l ON l.staff_id = s.id AND l.leave_date >= ${from}::date
        WHERE s.is_active GROUP BY s.id ORDER BY s.role, s.name`;
    return rows.map(r => ({ id: Number(r.id), name: String(r.name), role: String(r.role) as Role, floor: r.floor ? String(r.floor) : null, shift_start: Number(r.shift_start), shift_end: Number(r.shift_end), username: r.username ? String(r.username) : null, leave: (r.leave as string[]) ?? [] }));
};
const loadTeams = async () =>
    (await nurse`SELECT id, name, note, member_ids FROM or_teams WHERE is_active ORDER BY name`)
        .map(r => ({ id: Number(r.id), name: String(r.name), note: r.note ? String(r.note) : null, member_ids: intArr(r.member_ids) }));
/** บล็อกห้องรายสัปดาห์ + วันที่ปล่อยก่อนกำหนด (ตั้งแต่ from) */
const loadBlocks = async (from: string): Promise<Block[]> =>
    (await nurse`
        SELECT b.id, b.room_id, b.weekday, b.start_min, b.end_min, b.owner_name, b.case_type_ids, b.surgeon_ids, b.release_days,
               b.valid_from::text AS valid_from, b.valid_to::text AS valid_to,
               COALESCE(array_agg(r.release_date::text ORDER BY r.release_date) FILTER (WHERE r.release_date IS NOT NULL), '{}') AS released
        FROM or_blocks b LEFT JOIN or_block_releases r ON r.block_id = b.id AND r.release_date >= ${from}::date
        WHERE b.is_active GROUP BY b.id ORDER BY b.room_id, b.weekday, b.start_min`)
        .map(r => ({
            id: Number(r.id), room_id: Number(r.room_id), weekday: Number(r.weekday), start_min: Number(r.start_min), end_min: Number(r.end_min),
            owner_name: String(r.owner_name), case_type_ids: intArr(r.case_type_ids), surgeon_ids: intArr(r.surgeon_ids), release_days: Number(r.release_days),
            valid_from: r.valid_from ? String(r.valid_from) : null, valid_to: r.valid_to ? String(r.valid_to) : null, released: (r.released as string[]) ?? [],
        }));
const optInt = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const bookingShape = (r: Row) => ({
    id: Number(r.id), room_id: Number(r.room_id), op_date: String(r.op_date), start_min: Number(r.start_min), end_min: Number(r.end_min),
    case_type_id: Number(r.case_type_id), hn: r.hn ? String(r.hn) : null, patient_name: r.patient_name ? String(r.patient_name) : null,
    note: r.note ? String(r.note) : null, anes_type: String(r.anes_type) as AnesType, asa: r.asa ? String(r.asa) : null,
    preop_done: !!r.preop_done, anes_note: r.anes_note ? String(r.anes_note) : null, team_id: r.team_id ? Number(r.team_id) : null,
    staff_ids: intArr(r.staff_ids), created_by: r.created_by ? String(r.created_by) : null,
    actual_in_min: optInt(r.actual_in_min), actual_out_min: optInt(r.actual_out_min),
});
const BOOKING_COLS = nurse`id, room_id, op_date::text AS op_date, start_min, end_min, case_type_id, hn, patient_name, note, anes_type, asa, preop_done, anes_note, team_id, staff_ids, created_by, actual_in_min, actual_out_min`;

/** ข้อมูลตั้งค่าทั้งหมด + สิทธิ์ของผู้ใช้ (หน้าจอโหลดครั้งเดียวตอนเปิด) */
export const getSetup = async ({ set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canBook) return fail(set, 403, 'ไม่มีสิทธิ์ใช้ระบบจองห้องผ่าตัด');
    try {
        const from = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
        const [equipment, rooms, case_types, staff, teams, blocks] = await Promise.all([loadEquipment(), loadRooms(), loadCases(), loadStaff(from), loadTeams(), loadBlocks(from)]);
        return { success: true, can_manage: a.canManage, today: todayTH(), data: { equipment, rooms, case_types, staff, teams, blocks } };
    } catch (e) { return serverError(set, 'setup', e); }
};

/** การจองที่ยังไม่ยกเลิก ช่วง from–to (สูงสุด 62 วัน) */
export const listBookings = async ({ query, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canBook) return fail(set, 403, 'ไม่มีสิทธิ์ใช้ระบบจองห้องผ่าตัด');
    const { from, to } = (query ?? {}) as Row;
    const f = String(from ?? ''), t = String(to ?? from ?? '');
    if (!ISO.test(f) || !ISO.test(t) || t < f) return fail(set, 400, 'ช่วงวันที่ไม่ถูกต้อง');
    if ((Date.parse(t) - Date.parse(f)) / 864e5 > 62) return fail(set, 400, 'ดูได้ครั้งละไม่เกิน 62 วัน');
    try {
        const rows = await nurse`SELECT ${BOOKING_COLS} FROM or_bookings WHERE NOT is_cancelled AND op_date BETWEEN ${f}::date AND ${t}::date ORDER BY op_date, start_min`;
        return { success: true, data: rows.map(bookingShape) };
    } catch (e) { return serverError(set, 'list', e); }
};

/** ชื่อผู้ป่วยจาก HN (HIS อ่านอย่างเดียว) */
export const lookupPatient = async ({ query, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canBook) return fail(set, 403, 'ไม่มีสิทธิ์ใช้ระบบจองห้องผ่าตัด');
    const hn = String((query as Row)?.hn ?? '').trim();
    if (!/^\d{1,12}$/.test(hn)) return fail(set, 400, 'HN ต้องเป็นตัวเลข');
    try {
        const [pt] = await his.execute<RowDataPacket[]>(
            `SELECT hn, CONCAT(COALESCE(pname,''), COALESCE(fname,''), ' ', COALESCE(lname,'')) AS name, sex, birthday FROM patient WHERE hn = ? LIMIT 1`,
            [hn.padStart(9, '0')]);
        if (!pt.length) return fail(set, 404, `ไม่พบ HN ${hn} ใน HIS`);
        const b = pt[0].birthday ? new Date(pt[0].birthday) : null;
        const age = b && !Number.isNaN(b.getTime()) ? Math.floor((Date.now() - b.getTime()) / (365.25 * 864e5)) : null;
        return { success: true, data: { hn: String(pt[0].hn), name: String(pt[0].name ?? '').trim(), sex: pt[0].sex === '1' ? 'ชาย' : pt[0].sex === '2' ? 'หญิง' : null, age } };
    } catch (e) {
        console.error('OR booking patient lookup:', e);
        return fail(set, 500, 'ค้นข้อมูลผู้ป่วยจาก HIS ไม่สำเร็จ');
    }
};

/** จอง — ตรวจซ้ำทุกข้อในธุรกรรมเดียว ล็อกตามวันที่กันสองคนจองชนกันพร้อมกัน */
export const createBooking = async ({ body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canBook) return fail(set, 403, 'ไม่มีสิทธิ์จองห้องผ่าตัด');
    const p = (body ?? {}) as Row;
    const op_date = String(p.op_date ?? '');
    if (!ISO.test(op_date)) return fail(set, 400, 'วันที่ไม่ถูกต้อง');
    const anes_type = (ANES_TYPES as readonly string[]).includes(String(p.anes_type)) ? String(p.anes_type) as AnesType : 'ga';
    const draft = {
        room_id: Number(p.room_id), op_date, start_min: Number(p.start_min), end_min: Number(p.end_min),
        case_type_id: Number(p.case_type_id), anes_type, staff_ids: intArr(p.staff_ids),
    };
    const hn = p.hn ? String(p.hn).trim() : null;
    if (hn && !/^\d{1,12}$/.test(hn)) return fail(set, 400, 'HN ต้องเป็นตัวเลข');
    const asa = p.asa ? String(p.asa) : null;
    if (asa && !['1', '2', '3', '4', '5', '6'].includes(asa)) return fail(set, 400, 'ASA ไม่ถูกต้อง');
    try {
        const saved = await nurse.begin(async tx => {
            await tx`SELECT pg_advisory_xact_lock(hashtext(${'or_booking:' + op_date}))`;
            const [equipment, rooms, cases, staff, blocks] = await Promise.all([loadEquipment(), loadRooms(), loadCases(), loadStaff(op_date), loadBlocks(op_date)]);
            const day = (await tx`SELECT ${BOOKING_COLS} FROM or_bookings WHERE NOT is_cancelled AND op_date = ${op_date}::date`).map(bookingShape) as Booking[];
            const errs = checkBooking(draft, { rooms: rooms as Room[], equipment, cases: cases as CaseType[], staff: staff as Staff[], dayBookings: day, blocks, today: todayTH() });
            if (errs.length) return { errs };
            const [row] = await tx`
                INSERT INTO or_bookings ${tx({
                    ...draft, hn: hn ? hn.padStart(9, '0') : null,
                    patient_name: clean(p.patient_name, 200) || null, note: clean(p.note, 500) || null,
                    asa, preop_done: p.preop_done === true, anes_note: clean(p.anes_note, 500) || null,
                    team_id: Number(p.team_id) > 0 ? Number(p.team_id) : null,
                    created_by: a.info.username, updated_by: a.info.username,
                })}
                RETURNING ${BOOKING_COLS}`;
            return { row };
        });
        if ('errs' in saved) { set.status = 409; return { success: false, message: 'จองไม่ได้', errors: saved.errs }; }
        emitOrChanged(String((saved.row as Row).op_date));
        return { success: true, message: 'จองห้องผ่าตัดเรียบร้อย', data: bookingShape(saved.row as Row) };
    } catch (e) { return serverError(set, 'create', e); }
};

/** แก้ข้อมูลวิสัญญีของการจอง (ASA · ประเมินก่อนดมยา · บันทึก) — ไม่กระทบเวลา/ห้อง/ทีม */
export const updateBookingAnes = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canBook) return fail(set, 403, 'ไม่มีสิทธิ์แก้การจอง');
    const id = Number((params as Row).id);
    const p = (body ?? {}) as Row;
    const asa = p.asa ? String(p.asa) : null;
    if (asa && !['1', '2', '3', '4', '5', '6'].includes(asa)) return fail(set, 400, 'ASA ไม่ถูกต้อง');
    try {
        const rows = await nurse`
            UPDATE or_bookings SET asa = ${asa}, preop_done = ${p.preop_done === true}, anes_note = ${clean(p.anes_note, 500) || null},
                   updated_at = now(), updated_by = ${a.info.username}
            WHERE id = ${id} AND NOT is_cancelled RETURNING ${BOOKING_COLS}`;
        if (!rows.length) return fail(set, 404, 'ไม่พบการจอง');
        return { success: true, data: bookingShape(rows[0] as Row) };
    } catch (e) { return serverError(set, 'anes', e); }
};

/** ยกเลิกการจอง (เก็บแถวไว้พร้อมเหตุผล) */
export const cancelBooking = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canBook) return fail(set, 403, 'ไม่มีสิทธิ์ยกเลิกการจอง');
    const id = Number((params as Row).id);
    try {
        const rows = await nurse`
            UPDATE or_bookings SET is_cancelled = TRUE, cancel_reason = ${clean((body as Row)?.reason, 300) || null},
                   cancelled_at = now(), cancelled_by = ${a.info.username}, updated_at = now(), updated_by = ${a.info.username}
            WHERE id = ${id} AND NOT is_cancelled RETURNING id`;
        if (!rows.length) return fail(set, 404, 'ไม่พบการจอง หรือยกเลิกไปแล้ว');
        emitOrChanged();
        return { success: true, message: 'ยกเลิกการจองแล้ว' };
    } catch (e) { return serverError(set, 'cancel', e); }
};

/* ---------- ตั้งค่า (or_manager / แอดมิน) ---------- */
const KINDS = ['equipment', 'rooms', 'case-types', 'staff', 'teams', 'blocks'] as const;
type Kind = typeof KINDS[number];
const TABLE: Record<Kind, string> = { equipment: 'or_equipment', rooms: 'or_rooms', 'case-types': 'or_case_types', staff: 'or_staff', teams: 'or_teams', blocks: 'or_blocks' };

const slotOk = (m: number) => Number.isInteger(m) && m >= DAY_START && m <= DAY_END && m % STEP === 0;
const valuesOf = (kind: Kind, p: Row): Row | string => {
    const name = clean(p.name ?? p.owner_name, 200);
    if (!name) return 'กรุณาระบุชื่อ';
    switch (kind) {
        case 'equipment': {
            const qty = Number(p.qty ?? 1), turn = Number(p.turn_min ?? 0);
            if (!Number.isInteger(qty) || qty < 0 || qty > 99) return 'จำนวนเครื่องต้องเป็น 0–99';
            if (!Number.isInteger(turn) || turn < 0 || turn > 480) return 'เวลาพัก/ฆ่าเชื้อต้องเป็น 0–480 นาที';
            return { name, shared: p.shared === true, qty, turn_min: turn };
        }
        case 'rooms': {
            const status = p.status === 'maint' ? 'maint' : 'active';
            const open = Number(p.open_min ?? 480), close = Number(p.close_min ?? 960);
            if (!slotOk(open) || !slotOk(close) || close <= open) return 'เวลาเปิดห้องสำหรับเคสนัดไม่ถูกต้อง';
            return { name: name.slice(0, 100), floor: clean(p.floor, 50) || null, status, note: clean(p.note, 300) || null, equipment_ids: intArr(p.equipment_ids), sort_order: Number(p.sort_order) || 0, open_min: open, close_min: close };
        }
        case 'case-types': {
            const color = /^#[0-9a-fA-F]{6}$/.test(String(p.color)) ? String(p.color) : '#2f6fd6';
            const anes = (ANES_TYPES as readonly string[]).includes(String(p.anes_default)) ? String(p.anes_default) : 'ga';
            const req: Record<string, number> = {};
            const src = (p.staff_req ?? {}) as Row;
            for (const r of ROLES) { const n = Number(src[r] ?? 0); if (Number.isInteger(n) && n > 0 && n <= 9) req[r] = n; }
            return { name, color, anes_default: anes, required_equipment_ids: intArr(p.required_equipment_ids), staff_req: req };
        }
        case 'staff': {
            if (!(ROLES as readonly string[]).includes(String(p.role))) return 'ตำแหน่งไม่ถูกต้อง';
            const s = Number(p.shift_start), e = Number(p.shift_end);
            if (!(Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e <= 1440 && e > s)) return 'เวลาเวรไม่ถูกต้อง';
            return { name, role: String(p.role), floor: clean(p.floor, 50) || null, shift_start: s, shift_end: e, username: clean(p.username, 100) || null };
        }
        case 'teams':
            return { name, note: clean(p.note, 300) || null, member_ids: intArr(p.member_ids) };
        case 'blocks': {
            const room_id = Number(p.room_id), weekday = Number(p.weekday), s = Number(p.start_min), e = Number(p.end_min), rel = Number(p.release_days ?? 3);
            if (!(Number.isInteger(room_id) && room_id > 0)) return 'กรุณาเลือกห้อง';
            if (!(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6)) return 'วันในสัปดาห์ไม่ถูกต้อง';
            if (!slotOk(s) || !slotOk(e) || e <= s) return 'ช่วงเวลาบล็อกไม่ถูกต้อง';
            if (!(Number.isInteger(rel) && rel >= 0 && rel <= 60)) return 'ปล่อยคืนก่อนวันผ่าตัดต้องเป็น 0–60 วัน';
            const case_type_ids = intArr(p.case_type_ids), surgeon_ids = intArr(p.surgeon_ids);
            if (!case_type_ids.length && !surgeon_ids.length) return 'ระบุประเภทเคสหรือศัลยแพทย์ที่ใช้บล็อกนี้ได้อย่างน้อย 1 รายการ';
            const vf = p.valid_from ? String(p.valid_from) : null, vt = p.valid_to ? String(p.valid_to) : null;
            if ((vf && !ISO.test(vf)) || (vt && !ISO.test(vt)) || (vf && vt && vt < vf)) return 'ช่วงวันที่ใช้บล็อกไม่ถูกต้อง';
            return { owner_name: name, room_id, weekday, start_min: s, end_min: e, release_days: rel, case_type_ids, surgeon_ids, valid_from: vf, valid_to: vt };
        }
    }
};

/** เพิ่ม (ไม่มี id) หรือแก้ (มี id) รายการตั้งค่า */
export const saveSetting = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canManage) return fail(set, 403, 'เฉพาะผู้ดูแลห้องผ่าตัดหรือแอดมิน');
    const kind = String((params as Row).kind) as Kind;
    if (!KINDS.includes(kind)) return fail(set, 404, 'ไม่พบประเภทการตั้งค่า');
    const p = (body ?? {}) as Row;
    const v = valuesOf(kind, p);
    if (typeof v === 'string') return fail(set, 400, v);
    const table = TABLE[kind];
    const data = kind === 'case-types' ? { ...v, staff_req: nurse.json(v.staff_req as never) } : v;
    try {
        const id = Number(p.id);
        const rows = id > 0
            ? await nurse`UPDATE ${nurse(table)} SET ${nurse({ ...data, updated_at: new Date(), updated_by: a.info.username })} WHERE id = ${id} AND is_active RETURNING id`
            : await nurse`INSERT INTO ${nurse(table)} ${nurse({ ...data, created_by: a.info.username, updated_by: a.info.username })} RETURNING id`;
        if (!rows.length) return fail(set, 404, 'ไม่พบรายการ');
        emitOrChanged();
        return { success: true, message: 'บันทึกแล้ว', id: Number(rows[0].id) };
    } catch (e) { return serverError(set, `save ${kind}`, e); }
};

/** ปิดใช้งาน (ไม่ลบแถว เพราะการจองเก่ายังอ้างถึง) */
export const removeSetting = async ({ params, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canManage) return fail(set, 403, 'เฉพาะผู้ดูแลห้องผ่าตัดหรือแอดมิน');
    const kind = String((params as Row).kind) as Kind;
    if (!KINDS.includes(kind)) return fail(set, 404, 'ไม่พบประเภทการตั้งค่า');
    try {
        const rows = await nurse`UPDATE ${nurse(TABLE[kind])} SET is_active = FALSE, updated_at = now(), updated_by = ${a.info.username} WHERE id = ${Number((params as Row).id)} AND is_active RETURNING id`;
        if (!rows.length) return fail(set, 404, 'ไม่พบรายการ');
        emitOrChanged();
        return { success: true, message: 'ปิดใช้งานแล้ว' };
    } catch (e) { return serverError(set, `remove ${kind}`, e); }
};

/** วันลาของบุคลากร OR — on=true เพิ่ม · false ลบ */
export const setStaffLeave = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canManage) return fail(set, 403, 'เฉพาะผู้ดูแลห้องผ่าตัดหรือแอดมิน');
    const id = Number((params as Row).id);
    const p = (body ?? {}) as Row;
    const date = String(p.date ?? '');
    if (!ISO.test(date)) return fail(set, 400, 'วันที่ไม่ถูกต้อง');
    try {
        if (p.on === false) await nurse`DELETE FROM or_staff_leave WHERE staff_id = ${id} AND leave_date = ${date}::date`;
        else await nurse`INSERT INTO or_staff_leave (staff_id, leave_date, created_by) VALUES (${id}, ${date}::date, ${a.info.username}) ON CONFLICT DO NOTHING`;
        return { success: true };
    } catch (e) { return serverError(set, 'leave', e); }
};

/** เวลาเข้า-ออกห้องจริง (นาทีนับจากเที่ยงคืน · null = ล้าง) — บันทึกได้เฉพาะเคสวันนี้หรือย้อนหลัง */
export const setActual = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canBook) return fail(set, 403, 'ไม่มีสิทธิ์บันทึกเวลา');
    const id = Number((params as Row).id);
    const p = (body ?? {}) as Row;
    const val = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
    const tin = val(p.actual_in_min), tout = val(p.actual_out_min);
    for (const v of [tin, tout]) if (v !== null && !(Number.isInteger(v) && v >= 0 && v <= 1440)) return fail(set, 400, 'เวลาไม่ถูกต้อง');
    if (tout !== null && tin === null) return fail(set, 400, 'บันทึกเวลาเข้าห้องก่อน');
    if (tin !== null && tout !== null && tout <= tin) return fail(set, 400, 'เวลาออกห้องต้องหลังเวลาเข้าห้อง');
    try {
        const rows = await nurse`
            UPDATE or_bookings SET actual_in_min = ${tin}, actual_out_min = ${tout}, actual_by = ${a.info.username}, actual_at = now(),
                   updated_at = now(), updated_by = ${a.info.username}
            WHERE id = ${id} AND NOT is_cancelled AND op_date <= ${todayTH()}::date RETURNING ${BOOKING_COLS}`;
        if (!rows.length) return fail(set, 404, 'ไม่พบการจอง หรือยังไม่ถึงวันผ่าตัด');
        emitOrChanged(String(rows[0].op_date));
        return { success: true, data: bookingShape(rows[0] as Row) };
    } catch (e) { return serverError(set, 'actual', e); }
};

/** ปล่อยบล็อกวันที่ระบุให้ทุกคนจองก่อนกำหนด (on=false = ยกเลิกการปล่อย) */
export const releaseBlock = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canManage) return fail(set, 403, 'เฉพาะผู้ดูแลห้องผ่าตัดหรือแอดมิน');
    const id = Number((params as Row).id);
    const p = (body ?? {}) as Row;
    const date = String(p.date ?? '');
    if (!ISO.test(date)) return fail(set, 400, 'วันที่ไม่ถูกต้อง');
    try {
        if (p.on === false) await nurse`DELETE FROM or_block_releases WHERE block_id = ${id} AND release_date = ${date}::date`;
        else {
            const ok = await nurse`SELECT 1 FROM or_blocks WHERE id = ${id} AND is_active`;
            if (!ok.length) return fail(set, 404, 'ไม่พบบล็อก');
            await nurse`INSERT INTO or_block_releases (block_id, release_date, created_by) VALUES (${id}, ${date}::date, ${a.info.username}) ON CONFLICT DO NOTHING`;
        }
        return { success: true };
    } catch (e) { return serverError(set, 'release', e); }
};

/** เวลาที่ใช้จริงต่อประเภทเคส (ค่ากลาง 180 วันย้อนหลัง) ไว้ตั้งระยะเวลาเริ่มต้นตอนหาช่องจอง */
export const getStats = async ({ set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canBook) return fail(set, 403, 'ไม่มีสิทธิ์ใช้ระบบจองห้องผ่าตัด');
    try {
        const today = todayTH();
        const rows = await nurse`
            SELECT case_type_id,
                   count(*) FILTER (WHERE actual_in_min IS NOT NULL AND actual_out_min IS NOT NULL)::int AS n_actual,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY actual_out_min - actual_in_min)
                       FILTER (WHERE actual_in_min IS NOT NULL AND actual_out_min IS NOT NULL) AS median_actual,
                   count(*)::int AS n_booked,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY end_min - start_min) AS median_booked
            FROM or_bookings
            WHERE NOT is_cancelled AND op_date BETWEEN ${today}::date - 180 AND ${today}::date
            GROUP BY case_type_id`;
        return {
            success: true,
            data: rows.map(r => ({
                case_type_id: Number(r.case_type_id), n_actual: Number(r.n_actual), median_actual: r.median_actual === null ? null : Number(r.median_actual),
                n_booked: Number(r.n_booked), median_booked: r.median_booked === null ? null : Number(r.median_booked),
            })),
        };
    } catch (e) { return serverError(set, 'stats', e); }
};
