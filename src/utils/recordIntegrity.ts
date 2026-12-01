/**
 * การลงนาม การล็อก และประวัติการแก้ไขของแบบบันทึกทางการพยาบาล
 *
 * เป้าหมายคือให้ข้อมูลในระบบใช้แทนเวชระเบียนกระดาษได้:
 * - ลงนาม: ผู้ลงนามคือบัญชีที่เข้าสู่ระบบ (resolveActor) ไม่ใช่ชื่อที่พิมพ์มาจากหน้าจอ
 * - ล็อก: ผู้ลงนามแก้/ลบของตัวเองได้ภายใน LOCK_HOURS หลังลงนาม
 *         พ้นเวลานั้น หรือเป็นบันทึกของคนอื่น ต้องระบุเหตุผล (เหมือนขีดฆ่าแล้วเซ็นกำกับบนกระดาษ)
 * - ประวัติ: ทุกการแก้/ลบ เก็บฉบับเดิมทั้งแถวไว้ใน nursing_record_revisions ก่อนเสมอ
 * - ความถูกต้อง: content_hash (sha256) ของเนื้อหาที่ลงนาม ใช้ตรวจว่าแถวถูกแก้ตรงในฐานข้อมูลหรือไม่
 */

import { createHash } from 'node:crypto';
import type { Actor } from './nursingRecord';
import { toLocalDate } from './nursingRecord';

/** ผู้ลงนามแก้ของตัวเองได้โดยไม่ต้องระบุเหตุผลภายในกี่ชั่วโมงหลังลงนาม */
export const LOCK_HOURS = 24;
/** บันทึกที่เขียนหลังเวลาเหตุการณ์เกินกี่ชั่วโมง ถือเป็นการบันทึกย้อนหลัง (แสดงกำกับในเวชระเบียน) */
export const LATE_ENTRY_HOURS = 4;
/** เหตุผลการแก้ไขอย่างน้อยกี่ตัวอักษร */
export const AMEND_REASON_MIN = 5;

/** JSON ที่เรียงคีย์ทุกชั้น — ลำดับคีย์ที่ต่างกันต้องได้ hash เดียวกัน */
const stable = (v: unknown): string => {
    if (v === undefined) return 'null';
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (v instanceof Date) return JSON.stringify(fmtLocal(v));
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter(k => o[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`;
};

const pad = (n: number) => String(n).padStart(2, '0');

/** เวลาท้องถิ่นรูปแบบเดียว ('YYYY-MM-DD HH:mm:ss') ทั้งตอนบันทึก (Date) และตอนอ่านกลับ (ข้อความจาก TO_CHAR) */
export const fmtLocal = (v: unknown): string | null => {
    const d = toLocalDate(v);
    if (!d) return null;
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

export const contentHash = (content: unknown) => createHash('sha256').update(stable(content)).digest('hex');

/** คอลัมน์ลงนามสำหรับ INSERT/UPDATE */
export const signValues = (actor: Actor, content: unknown) => ({
    signed_by: actor.username,
    signed_name: actor.fullname.slice(0, 200),
    signed_position: actor.positionName ? actor.positionName.slice(0, 200) : null,
    signed_at: new Date(),
    content_hash: contentHash(content),
});

type Row = Record<string, unknown>;

/** แถวเก่าที่บันทึกก่อนมีการลงนาม ใช้ผู้สร้าง/เวลาสร้างแทน */
const signerOf = (row: Row) => String(row.signed_by ?? row.created_by ?? '');
const signedAtOf = (row: Row) => toLocalDate(row.signed_at ?? row.created_at);

export const isLocked = (row: Row, username: string) => {
    if (!username || signerOf(row) !== username) return true;
    const at = signedAtOf(row);
    if (!at) return true;
    return Date.now() - at.getTime() > LOCK_HOURS * 3600_000;
};

/**
 * ตรวจก่อนแก้/ลบ — null = ผ่าน, อย่างอื่น = คำตอบ 423 ที่ส่งกลับได้เลย
 * หน้าจอดู code AMEND_REASON_REQUIRED แล้วถามเหตุผลจากผู้ใช้ ส่งกลับมาใน amend_reason
 */
export const amendGuard = (row: Row, actor: Actor, reason: string | null) => {
    if (!isLocked(row, actor.username)) return null;
    if ((reason ?? '').trim().length >= AMEND_REASON_MIN) return null;
    const own = signerOf(row) === actor.username;
    return {
        success: false,
        code: 'AMEND_REASON_REQUIRED',
        message: own
            ? `บันทึกนี้ลงนามเกิน ${LOCK_HOURS} ชั่วโมงแล้ว ต้องระบุเหตุผลการแก้ไข (อย่างน้อย ${AMEND_REASON_MIN} ตัวอักษร)`
            : `บันทึกนี้ลงนามโดยผู้อื่น ต้องระบุเหตุผลการแก้ไข (อย่างน้อย ${AMEND_REASON_MIN} ตัวอักษร)`,
    };
};

export const reasonOf = (p: Row) => {
    const s = String(p.amend_reason ?? '').trim();
    return s ? s.slice(0, 1000) : null;
};

/** ทุกอย่างที่ query ของ postgres.js ทำได้ (ใช้ได้ทั้ง nurse และ transaction) */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sql = any;

/** เก็บฉบับเดิมทั้งแถวก่อนแก้/ลบ */
export const saveRevision = async (
    sql: Sql, table: string, row: Row, action: 'update' | 'delete', reason: string | null, actor: Actor,
) => {
    await sql`
        INSERT INTO nursing_record_revisions ${sql({
            source_table: table,
            record_id: Number(row.id),
            an: row.an ?? null,
            version: Number(row.version ?? 1),
            action,
            snapshot: sql.json(JSON.parse(JSON.stringify(row))),
            content_hash: row.content_hash ?? null,
            reason,
            changed_by: actor.username,
            changed_name: actor.fullname.slice(0, 200),
            changed_at: new Date(),
        })}`;
};

/**
 * ข้อมูลการลงนามที่ส่งให้หน้าจอ/ใบพิมพ์
 * hash_ok: true = เนื้อหาตรงกับตอนลงนาม · false = ถูกแก้นอกระบบ · null = แถวเก่าที่ยังไม่มี hash
 */
export const integrityMeta = (row: Row, content: unknown, username: string) => {
    const signedAt = signedAtOf(row);
    const recordAt = toLocalDate(row.record_datetime);
    const createdAt = toLocalDate(row.created_at);
    return {
        signed_name: (row.signed_name ?? row.nurse_name ?? null) as string | null,
        signed_position: (row.signed_position ?? null) as string | null,
        signed_at: signedAt ? fmtLocal(signedAt) : null,
        version: Number(row.version ?? 1),
        locked: isLocked(row, username),
        late_entry: !!(recordAt && createdAt && createdAt.getTime() - recordAt.getTime() > LATE_ENTRY_HOURS * 3600_000),
        hash_ok: row.content_hash ? row.content_hash === contentHash(content) : null,
    };
};

/** ตารางยังไม่ถูกสร้าง/ยังไม่เพิ่มคอลัมน์ (ยังไม่ได้รัน sql) */
export const schemaNotReady = (e: unknown) => {
    const code = (e as { code?: string })?.code;
    return code === '42P01' || code === '42703';
};
export const NOT_READY_PAPERLESS = {
    success: false,
    message: 'ฐานข้อมูลยังไม่พร้อม (ต้องรัน sql/2026-11-30_paperless_records.sql)',
};
