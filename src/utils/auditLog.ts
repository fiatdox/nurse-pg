/**
 * Audit log ของเวชระเบียนทางการพยาบาล — ใคร เปิดดู/บันทึก/แก้/ลบ/พิมพ์ ของ AN ไหน เมื่อไร
 *
 * เก็บเฉพาะเมตาดาต้า ไม่เก็บเนื้อหาที่บันทึก (เนื้อหาเดิมอยู่ใน nursing_record_revisions แล้ว)
 * เขียนแบบไม่รอผล: audit ล้มต้องไม่ทำให้การบันทึกของพยาบาลล้มตาม แต่ต้องมี log บอก
 */

import { nurse } from '../db';

export type AuditAction = 'view' | 'create' | 'update' | 'delete' | 'export';

let warnedMissing = false;

export const writeAudit = (e: {
    username: string | null; action: AuditAction; method?: string; path?: string;
    an?: string | null; recordId?: number | null; status?: number | null; ip?: string | null;
}) => {
    nurse`
        INSERT INTO nursing_audit_log ${nurse({
            at: new Date(),
            username: e.username?.slice(0, 100) ?? null,
            action: e.action,
            method: e.method?.slice(0, 10) ?? null,
            path: e.path?.slice(0, 300) ?? null,
            an: e.an?.slice(0, 20) ?? null,
            record_id: e.recordId ?? null,
            status: e.status ?? null,
            ip: e.ip?.slice(0, 60) ?? null,
        })}`.catch((err: { code?: string }) => {
        if (err?.code === '42P01') {
            if (!warnedMissing) {
                warnedMissing = true;
                console.warn('nursing_audit_log ยังไม่ถูกสร้าง (รัน sql/2026-11-30_paperless_records.sql) — ยังไม่บันทึก audit');
            }
            return;
        }
        console.error('Audit log error:', err);
    });
};

const ACTION_BY_METHOD: Record<string, AuditAction> = { GET: 'view', POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' };

/**
 * เรียกจาก onAfterResponse ของ route บันทึกทางการพยาบาล
 * บันทึกเฉพาะคำขอที่ผูกกับผู้ป่วย (มี AN) หรือกับแถวใดแถวหนึ่ง (มี id) ตัดคำขอรายการรหัส/สถิติที่ไม่ใช่เวชระเบียนรายคนออก
 */
export const auditFromContext = (ctx: {
    request: Request; params?: Record<string, string>; body?: unknown; set: { status?: number | string };
    user?: { username?: string } | null; server?: { requestIP?: (r: Request) => { address?: string } | null } | null;
}) => {
    const method = ctx.request.method.toUpperCase();
    const url = new URL(ctx.request.url);
    const params = ctx.params ?? {};
    const body = (ctx.body && typeof ctx.body === 'object' ? ctx.body : {}) as Record<string, unknown>;
    const an = String(params.an ?? body.an ?? url.searchParams.get('an') ?? '').trim() || null;
    const idNum = Number(params.id);
    const recordId = Number.isInteger(idNum) && idNum > 0 ? idNum : null;
    if (!an && !recordId) return;
    const action: AuditAction = /\/chart\//.test(url.pathname) ? 'export' : (ACTION_BY_METHOD[method] ?? 'view');
    const status = typeof ctx.set.status === 'number' ? ctx.set.status : Number(ctx.set.status) || 200;
    writeAudit({
        username: ctx.user?.username ?? null,
        action, method, path: url.pathname, an, recordId, status,
        ip: ctx.server?.requestIP?.(ctx.request)?.address ?? null,
    });
};
