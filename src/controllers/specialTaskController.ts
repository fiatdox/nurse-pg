import { core_kon, nurse } from '../db';
import { isAdmin } from './systemSettingsController';
import { resolveActor } from '../utils/nursingRecord';
import { sanitizeHTML } from '../utils/sanitize';
import { TASKS, isTaskKey } from '../utils/specialTask';

/**
 * ตั้งค่าผู้รับผิดชอบงานเฉพาะกิจ (เช่น Case Manager ของ NSTE-CARE) — เฉพาะผู้ดูแลระบบ
 *
 * เลือกคนจากทะเบียนบุคลากร (core_kon.users) ไม่รับชื่อจาก client
 * เอาออก = ปิดการใช้งาน (is_active = false) ไม่ลบแถว เพื่อให้ย้อนดูได้ว่าใครเคยรับผิดชอบช่วงไหน
 */

type Ctx = { body?: unknown; query?: Record<string, string | undefined>; set: { status?: number | string }; user?: unknown };

const missingSchema = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code ?? ''));
const NOT_READY = { success: false, ready: false, message: 'ยังไม่ได้ติดตั้งตารางงานเฉพาะกิจ (ต้องรัน sql/2026-12-10_nste_care.sql)' };
const fail = (set: Ctx['set'], status: number, message: string) => { set.status = status; return { success: false, message }; };
const serverError = (set: Ctx['set'], label: string, e: unknown) => {
    if (missingSchema(e)) { set.status = 503; return NOT_READY; }
    console.error(`Special task ${label} error:`, e);
    set.status = 500;
    return { success: false, message: 'Internal Server Error' };
};
const clean = (v: unknown) => (v == null ? null : sanitizeHTML(String(v)));

/** รายชื่อผู้รับผิดชอบ (รวมที่เอาออกแล้ว) + รายการงานที่ตั้งได้ */
export const listTaskMembers = async ({ query, set, user }: Ctx) => {
    if (!await isAdmin(user)) return fail(set, 403, 'เฉพาะผู้ดูแลระบบ');
    const task = query?.task;
    if (!isTaskKey(task)) return fail(set, 400, 'ไม่รู้จักงานนี้');
    try {
        const rows = await nurse`
            SELECT member_id, username, fullname, position_name, major_name, is_active,
                   added_by_name, TO_CHAR(added_at, 'YYYY-MM-DD HH24:MI') AS added_at,
                   removed_by_name, TO_CHAR(removed_at, 'YYYY-MM-DD HH24:MI') AS removed_at
            FROM special_task_members
            WHERE task_key = ${task}
            ORDER BY is_active DESC, fullname`;
        return {
            success: true,
            data: {
                task, label: TASKS[task].label,
                members: rows.map(r => ({
                    member_id: Number(r.member_id), username: String(r.username),
                    fullname: clean(r.fullname), position_name: clean(r.position_name), major_name: clean(r.major_name),
                    is_active: r.is_active === true,
                    added_by_name: clean(r.added_by_name), added_at: r.added_at,
                    removed_by_name: clean(r.removed_by_name), removed_at: r.removed_at,
                })),
            },
        };
    } catch (e) {
        return serverError(set, 'list', e);
    }
};

/** ค้นบุคลากรจากทะเบียน (ชื่อ นามสกุล หรือ username อย่างน้อย 2 ตัวอักษร) — ไม่ส่งเลขบัตร */
export const searchStaffForTask = async ({ query, set, user }: Ctx) => {
    if (!await isAdmin(user)) return fail(set, 403, 'เฉพาะผู้ดูแลระบบ');
    const q = String(query?.q ?? '').trim().slice(0, 50);
    if (q.length < 2) return { success: true, data: [] };
    const like = `%${q.replace(/[\\%_]/g, m => `\\${m}`)}%`;
    try {
        const rows = await core_kon`
            SELECT u.username, CONCAT(u.pname, u.fname, ' ', u.lname) AS fullname,
                   up.position_name, mj."name" AS major_name
            FROM users u
            LEFT JOIN user_positions up ON up.user_position_id = u.user_position_id
            LEFT JOIN majors mj ON mj.major_id = u.major_id
            WHERE u.username ILIKE ${like} OR u.fname ILIKE ${like} OR u.lname ILIKE ${like}
               OR CONCAT(u.fname, ' ', u.lname) ILIKE ${like}
            ORDER BY u.fname, u.lname
            LIMIT 20`;
        return {
            success: true,
            data: rows.map(r => ({
                username: String(r.username), fullname: clean(r.fullname),
                position_name: clean(r.position_name), major_name: clean(r.major_name),
            })),
        };
    } catch (e) {
        console.error('Special task staff search error:', e);
        set.status = 500;
        return { success: false, message: 'ค้นหาบุคลากรไม่สำเร็จ' };
    }
};

/** เพิ่ม (หรือเปิดใช้อีกครั้ง) ผู้รับผิดชอบ */
export const addTaskMember = async ({ body, set, user }: Ctx) => {
    if (!await isAdmin(user)) return fail(set, 403, 'เฉพาะผู้ดูแลระบบ');
    const b = (body ?? {}) as { task?: unknown; username?: unknown };
    if (!isTaskKey(b.task)) return fail(set, 400, 'ไม่รู้จักงานนี้');
    const username = String(b.username ?? '').trim();
    if (!username || username.length > 100) return fail(set, 400, 'กรุณาเลือกบุคลากร');

    /* ชื่อ ตำแหน่ง กลุ่มงาน อ่านจากทะเบียนเอง ไม่เชื่อค่าที่หน้าจอส่งมา */
    const person = await resolveActor({ username });
    if (!person) return fail(set, 404, 'ไม่พบบุคลากรนี้ในทะเบียน');
    const me = await resolveActor(user);
    try {
        await nurse`
            INSERT INTO special_task_members (task_key, username, fullname, position_name, major_name, is_active, added_by, added_by_name)
            VALUES (${b.task}, ${person.username}, ${person.fullname}, ${person.positionName || null}, ${person.majorName || null}, true,
                    ${me?.username ?? null}, ${me?.fullname ?? null})
            ON CONFLICT (task_key, username) DO UPDATE SET
                fullname = EXCLUDED.fullname, position_name = EXCLUDED.position_name, major_name = EXCLUDED.major_name,
                is_active = true, added_by = EXCLUDED.added_by, added_by_name = EXCLUDED.added_by_name, added_at = now(),
                removed_by = NULL, removed_by_name = NULL, removed_at = NULL`;
        return { success: true, message: `เพิ่ม ${person.fullname} เป็น ${TASKS[b.task].label} แล้ว` };
    } catch (e) {
        return serverError(set, 'add', e);
    }
};

/** เอาออก (ปิดการใช้งาน ไม่ลบประวัติ) */
export const removeTaskMember = async ({ body, set, user }: Ctx) => {
    if (!await isAdmin(user)) return fail(set, 403, 'เฉพาะผู้ดูแลระบบ');
    const id = Number((body as { member_id?: unknown })?.member_id);
    if (!Number.isInteger(id) || id < 1) return fail(set, 400, 'ไม่พบรายการ');
    const me = await resolveActor(user);
    try {
        const r = await nurse`
            UPDATE special_task_members
            SET is_active = false, removed_by = ${me?.username ?? null}, removed_by_name = ${me?.fullname ?? null}, removed_at = now()
            WHERE member_id = ${id} AND is_active
            RETURNING fullname`;
        if (!r.length) return fail(set, 404, 'ไม่พบรายการ หรือเอาออกไปแล้ว');
        return { success: true, message: `เอา ${r[0].fullname ?? ''} ออกแล้ว` };
    } catch (e) {
        return serverError(set, 'remove', e);
    }
};
