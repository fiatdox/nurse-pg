import type { Context } from 'elysia';
import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { toLocalDate, shiftOfTime, resolveActor } from '../utils/nursingRecord';
import { signValues, amendGuard, reasonOf, saveRevision, integrityMeta, schemaNotReady } from '../utils/recordIntegrity';
import { assessmentContent } from './scoredAssessmentController';

/**
 * แบบประเมินความเสี่ยงพลัดตกหกล้ม (Morse Fall Scale) — เก็บในตารางรวม nursing_assessments (assessment_type = 'fall_risk')
 * คะแนนรายข้อใน items · คะแนนรวมและระดับคำนวณที่ server จากรายข้อ ไม่เชื่อค่าที่ส่งมา
 * หนึ่งวันต่อหนึ่งการประเมิน (แสดงในฟอร์มปรอททีละวัน) — วันเดิมให้แก้รายการเดิม
 * ผู้ประเมิน/ผู้ลงนามมาจากบัญชีที่เข้าสู่ระบบ · แก้/ลบหลังล็อกต้องระบุเหตุผล (utils/recordIntegrity)
 */
const TYPE = 'fall_risk';

/** ค่าที่ยอมรับของแต่ละข้อ (Morse Fall Scale) */
const MORSE: Record<string, number[]> = {
    history_of_falling: [0, 25],
    secondary_diagnosis: [0, 15],
    ambulatory_aid: [0, 15, 30],
    iv_heparin_lock: [0, 20],
    gait: [0, 10, 20],
    mental_status: [0, 15],
};
const MORSE_KEYS = Object.keys(MORSE);

/** 0-24 low · 25-44 moderate · ≥45 high */
const riskOf = (score: number) => (score <= 24 ? 'low' : score <= 44 ? 'moderate' : 'high');

const missingTable = schemaNotReady;
const NOT_READY = { success: false, message: 'ฐานข้อมูลยังไม่พร้อม (ต้องรัน sql/2026-11-26_nursing_assessments_merge.sql และ sql/2026-11-30_paperless_records.sql)' };
const NO_ACTOR = { success: false, message: 'ไม่พบข้อมูลบุคลากรของบัญชีนี้ จึงลงนามบันทึกไม่ได้' };

/** แถวในฐานข้อมูล → รูปแบบที่หน้าจอใช้ (รายข้อแตกออกจาก items) */
const toRecord = (r: Record<string, unknown>, username = '') => {
    const items = (r.items ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {
        id: Number(r.id), an: r.an, record_datetime: r.record_datetime, shift: r.shift,
        total_score: r.total_score, risk_level: r.risk_level,
        interventions: typeof r.interventions === 'string' ? sanitizeHTML(r.interventions) : null,
        nurse_name: typeof (r.signed_name ?? r.nurse_name) === 'string' ? sanitizeHTML(String(r.signed_name ?? r.nurse_name)) : null,
        ward_code: r.ward_code, updated_at: r.updated_at,
    };
    for (const k of MORSE_KEYS) out[k] = Number(items[k] ?? 0);
    return { ...out, ...integrityMeta(r, assessmentContent(r.an, TYPE, r), username) };
};

const SELECT_COLS = nurse`
    id, an, ward_code, TO_CHAR(record_datetime, 'YYYY-MM-DD HH24:MI:SS') AS record_datetime, shift,
    items, total_score, risk_level, interventions, details, note, nurse_name,
    signed_by, signed_name, signed_position, TO_CHAR(signed_at, 'YYYY-MM-DD HH24:MI:SS') AS signed_at,
    content_hash, version, created_by, TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at,
    TO_CHAR(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at`;

/** ตรวจค่าจากฟอร์ม คืน string = ข้อความผิดพลาด (400) */
const buildValues = (p: Record<string, unknown>) => {
    if (!String(p.ward_code ?? '').trim()) return 'กรุณาระบุ ward_code';
    const items: Record<string, number> = {};
    let total = 0;
    for (const k of MORSE_KEYS) {
        const n = Number(p[k]);
        if (p[k] === null || p[k] === undefined || p[k] === '' || !MORSE[k].includes(n)) {
            return 'ต้องตอบ Morse Fall Scale ให้ครบทั้ง 6 ข้อ ด้วยคะแนนที่กำหนด';
        }
        items[k] = n;
        total += n;
    }
    const at = toLocalDate(p.record_datetime) ?? new Date();
    if (at.getTime() - Date.now() > 5 * 60 * 1000) return 'เวลาที่ประเมินต้องไม่เป็นเวลาในอนาคต';
    const text = (v: unknown, max: number) => {
        const s = String(v ?? '').trim();
        return s ? s.slice(0, max) : null;
    };
    return {
        at,
        values: {
            ward_code: String(p.ward_code).trim().slice(0, 20),
            ward_name: text(p.ward_name, 200),
            record_datetime: at,
            shift: shiftOfTime(at),
            items,
            total_score: total,
            risk_level: riskOf(total),
            interventions: text(p.interventions, 4000),
            staff_id: text(p.staff_id, 50),
        } as Record<string, unknown>,
    };
};

/** วันตามเวลาท้องถิ่น (YYYY-MM-DD) — ไม่ส่ง Date ไปเทียบเพราะจะถูกแปลงเป็น UTC แล้ววันเลื่อนได้ */
const localDay = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** วันเดียวกันของ AN นี้มีการประเมินแล้วหรือยัง (ไม่นับแถว exceptId) */
const sameDay = async (an: string, at: Date, exceptId = 0) => nurse`
    SELECT id, nurse_name FROM nursing_assessments
    WHERE an = ${an} AND assessment_type = ${TYPE} AND is_deleted IS NOT TRUE
      AND record_datetime::date = ${localDay(at)}::date AND id <> ${exceptId}
    LIMIT 1`;

// ---------- ดึงตาม AN ----------
export const getFallRiskByAN = async ({ params, set, user }: Context & { user: any }) => {
    const an = String((params as { an: string }).an ?? '').trim();
    if (!an) { set.status = 400; return { success: false, message: 'กรุณาระบุ an' }; }
    try {
        const rows = await nurse`
            SELECT ${SELECT_COLS} FROM nursing_assessments
            WHERE an = ${an} AND assessment_type = ${TYPE} AND is_deleted IS NOT TRUE
            ORDER BY record_datetime DESC, id DESC LIMIT 500`;
        const me = String(user?.username ?? '');
        return { success: true, data: rows.map(r => toRecord(r as Record<string, unknown>, me)) };
    } catch (error) {
        if (missingTable(error)) { set.status = 503; return NOT_READY; }
        console.error('Get fall risk error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

// ---------- บันทึกใหม่ ----------
export const saveFallRisk = async ({ body, set, user }: Context & { user: any }) => {
    const p = (body ?? {}) as Record<string, unknown>;
    const an = String(p.an ?? '').trim();
    if (!an || an.length > 20) { set.status = 400; return { success: false, message: 'กรุณาระบุ an' }; }
    const built = buildValues(p);
    if (typeof built === 'string') { set.status = 400; return { success: false, message: built }; }
    const actor = await resolveActor(user);
    if (!actor) { set.status = 403; return NO_ACTOR; }
    try {
        const dup = await sameDay(an, built.at);
        if (dup.length > 0) {
            set.status = 409;
            return {
                success: false,
                message: 'วันนี้มีการประเมินความเสี่ยงพลัดตกหกล้มแล้ว (วันละ 1 ครั้ง) กรุณาแก้รายการเดิม',
                existing_id: Number(dup[0].id),
            };
        }
        const saved = await nurse`
            INSERT INTO nursing_assessments ${nurse({
                an, assessment_type: TYPE, ...built.values, items: nurse.json(built.values.items as never),
                nurse_name: actor.fullname.slice(0, 200),
                ...signValues(actor, assessmentContent(an, TYPE, built.values)), version: 1,
                created_at: new Date(), created_by: actor.username, updated_at: new Date(), updated_by: actor.username,
            })}
            RETURNING ${SELECT_COLS}`;
        return { success: true, message: 'บันทึกและลงนามเรียบร้อยแล้ว', data: toRecord(saved[0] as Record<string, unknown>, actor.username) };
    } catch (error) {
        if (missingTable(error)) { set.status = 503; return NOT_READY; }
        console.error('Save fall risk error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

// ---------- แก้ไข (แถวเดิม ต้องตรง an) ----------
export const updateFallRisk = async ({ params, body, set, user }: Context & { user: any }) => {
    const id = Number((params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0) { set.status = 400; return { success: false, message: 'id ไม่ถูกต้อง' }; }
    const p = (body ?? {}) as Record<string, unknown>;
    const an = String(p.an ?? '').trim();
    if (!an) { set.status = 400; return { success: false, message: 'กรุณาระบุ an' }; }
    const built = buildValues(p);
    if (typeof built === 'string') { set.status = 400; return { success: false, message: built }; }
    const actor = await resolveActor(user);
    if (!actor) { set.status = 403; return NO_ACTOR; }
    const reason = reasonOf(p);
    try {
        const dup = await sameDay(an, built.at, id);
        if (dup.length > 0) {
            set.status = 409;
            return { success: false, message: 'วันที่เลือกมีการประเมินอื่นอยู่แล้ว (วันละ 1 ครั้ง)', existing_id: Number(dup[0].id) };
        }
        const result = await nurse.begin(async sql => {
            const cur = await sql`
                SELECT * FROM nursing_assessments
                WHERE id = ${id} AND an = ${an} AND assessment_type = ${TYPE} AND is_deleted IS NOT TRUE
                FOR UPDATE`;
            if (cur.length === 0) return { status: 404, body: { success: false, message: 'ไม่พบรายการที่ต้องการแก้ไข (อาจถูกลบไปแล้ว)' } as Record<string, unknown> };
            const guard = amendGuard(cur[0], actor, reason);
            if (guard) return { status: 423, body: guard as Record<string, unknown> };
            await saveRevision(sql, 'nursing_assessments', cur[0], 'update', reason, actor);
            const saved = await sql`
                UPDATE nursing_assessments
                SET ${sql({
                    ...built.values, items: sql.json(built.values.items as never),
                    nurse_name: actor.fullname.slice(0, 200),
                    ...signValues(actor, assessmentContent(an, TYPE, built.values)),
                    version: Number(cur[0].version ?? 1) + 1,
                    updated_at: new Date(), updated_by: actor.username,
                })}
                WHERE id = ${id}
                RETURNING ${SELECT_COLS}`;
            return { status: 200, body: { success: true, message: 'แก้ไขและลงนามใหม่เรียบร้อยแล้ว', data: toRecord(saved[0] as Record<string, unknown>, actor.username) } as Record<string, unknown> };
        });
        set.status = result.status;
        return result.body;
    } catch (error) {
        if (missingTable(error)) { set.status = 503; return NOT_READY; }
        console.error('Update fall risk error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

// ---------- ลบ (soft delete) ----------
export const deleteFallRisk = async ({ params, body, query, set, user }: Context & { user: any }) => {
    const id = Number((params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0) { set.status = 400; return { success: false, message: 'id ไม่ถูกต้อง' }; }
    const actor = await resolveActor(user);
    if (!actor) { set.status = 403; return NO_ACTOR; }
    const reason = reasonOf({
        amend_reason: (body as Record<string, unknown> | undefined)?.amend_reason ?? (query as Record<string, unknown> | undefined)?.amend_reason,
    });
    try {
        const result = await nurse.begin(async sql => {
            const cur = await sql`
                SELECT * FROM nursing_assessments
                WHERE id = ${id} AND assessment_type = ${TYPE} AND is_deleted IS NOT TRUE
                FOR UPDATE`;
            if (cur.length === 0) return { status: 404, body: { success: false, message: 'ไม่พบรายการที่ต้องการลบ' } as Record<string, unknown> };
            const guard = amendGuard(cur[0], actor, reason);
            if (guard) return { status: 423, body: guard as Record<string, unknown> };
            await saveRevision(sql, 'nursing_assessments', cur[0], 'delete', reason, actor);
            await sql`
                UPDATE nursing_assessments SET is_deleted = TRUE, updated_at = ${new Date()}, updated_by = ${actor.username}
                WHERE id = ${id}`;
            return { status: 200, body: { success: true, message: 'ลบรายการเรียบร้อยแล้ว (เก็บฉบับเดิมไว้ในประวัติ)' } as Record<string, unknown> };
        });
        set.status = result.status;
        return result.body;
    } catch (error) {
        if (missingTable(error)) { set.status = 503; return NOT_READY; }
        console.error('Delete fall risk error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
