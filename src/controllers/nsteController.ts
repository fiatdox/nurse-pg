import { nurse } from '../db';
import { resolveGroups } from '../utils/userGroup';
import { tasksOf } from '../utils/specialTask';
import { sanitizeHTML } from '../utils/sanitize';
import { candidatesOn, visitForCase, namesOf, caseSnapshot, minutesDiff, analyticsHis, type CaseSnapshot, type Candidate } from '../utils/nsteHis';
import {
    STEP_CODES, STEP_STATUS, STEP_WRITER, DELAY_CODES, isStepCode, cleanStepData, type StepCode, type StepStatus,
} from '../utils/nsteSteps';
import { cleanConsult, consultSummary } from '../utils/nsteConsult';

/**
 * NSTE-CARE — ติดตามผู้ป่วยเจ็บหน้าอก / NSTE-ACS ตาม Flow F1–F12 (หมวดงานเฉพาะกิจ)
 *
 * เคสเปิดจาก visit ใน HIS (1 VN = 1 เคส): ระบบเสนอรายชื่อที่สั่ง hs Troponin I หรือได้รหัส R07.4/I20.0/I21.4
 * ไม่เปิดเคสเองจาก ICD-10 เพราะรหัสมักลงทีหลังตอนสรุป visit — พยาบาลกดเปิดเคส เวลาที่กด = เวลาแจ้งเตือน (Alert)
 * Case Manager กดรับเคส = Acknowledge
 *
 * สิทธิ์ (ตรวจที่เซิร์ฟเวอร์ทุกครั้ง):
 *   ดู / เปิดเคส / F1–F3 = กลุ่มงานพยาบาล + Case Manager + แอดมิน
 *   รับเคส / F4–F12 / ปิด-ยกเลิกเคส = Case Manager (ตั้งที่หน้าตั้งค่า) + แอดมิน
 * ข้อมูลจาก HIS อ่านอย่างเดียว ไม่เก็บสำเนาไว้ฝั่งเรา (ยกเว้น hn/vn/an/วันที่ที่ใช้ผูกเคส)
 */

type Ctx = {
    body?: unknown; query?: Record<string, string | undefined>; params?: Record<string, string | undefined>;
    set: { status?: number | string }; user?: unknown;
};

const missingSchema = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code ?? ''));
const NOT_READY = { success: false, ready: false, message: 'ยังไม่ได้ติดตั้งตาราง NSTE-CARE (ต้องรัน sql/2026-12-10_nste_care.sql)' };
const fail = (set: Ctx['set'], status: number, message: string) => { set.status = status; return { success: false, message }; };
const serverError = (set: Ctx['set'], label: string, e: unknown) => {
    if (missingSchema(e)) { set.status = 503; return NOT_READY; }
    console.error(`NSTE ${label} error:`, e);
    set.status = 500;
    return { success: false, message: 'Internal Server Error' };
};
const clean = (v: unknown) => (v == null ? null : sanitizeHTML(String(v)));
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const DT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/;
const nowLocal = () => {
    const d = new Date(), p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const access = async (user: unknown) => {
    const info = await resolveGroups(user);
    if (!info) return null;
    const tasks = await tasksOf(info.username);
    const isCm = tasks.includes('nste_cm');
    const isNurse = info.groups.includes('nursing');
    return {
        info, isCm, isAdmin: info.isAdmin,
        canView: isNurse || isCm || info.isAdmin,
        canNurse: isNurse || isCm || info.isAdmin,
        canCm: isCm || info.isAdmin,
    };
};
type Access = NonNullable<Awaited<ReturnType<typeof access>>>;
const canWriteStep = (a: Access, code: StepCode) => (STEP_WRITER[code] === 'nurse' ? a.canNurse : a.canCm);

/** สิทธิ์ของผู้ใช้คนนี้ + ตัวเลือกรหัสล่าช้า (หน้าจอใช้ตัดสินว่าจะเปิดปุ่มไหน) */
export const getNsteAccess = async ({ set, user }: Ctx) => {
    const a = await access(user);
    if (!a) return fail(set, 401, 'ไม่พบข้อมูลผู้ใช้');
    return {
        success: true,
        data: {
            can_view: a.canView, can_nurse: a.canNurse, can_cm: a.canCm, is_cm: a.isCm, is_admin: a.isAdmin,
            fullname: a.info.fullname, delay_codes: DELAY_CODES,
        },
    };
};

/** ดึงรายชื่อเสนอเปิดเคสได้ไม่เกินกี่วันต่อครั้ง — ทุกวันต้องคิวรี HIS แยก */
const CANDIDATE_MAX_DAYS = 31;

/**
 * รายชื่อที่ระบบเสนอให้เปิดเคสในวันที่หรือช่วงวันที่เลือก (บอกเลขเคสของรายที่เปิดแล้ว)
 * รับได้ทั้ง date=YYYY-MM-DD (วันเดียว แบบเดิม) หรือ from/to (ช่วงวัน ไม่เกิน 31 วัน)
 */
export const listNsteCandidates = async ({ query, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canNurse) return fail(set, 403, 'เฉพาะพยาบาลและ Case Manager');
    const from = String(query?.from ?? query?.date ?? ''), to = String(query?.to ?? query?.date ?? '');
    if (!ISO.test(from) || !ISO.test(to) || from > to) return fail(set, 400, 'รูปแบบวันที่ต้องเป็น YYYY-MM-DD และวันเริ่มต้องไม่หลังวันสิ้นสุด');
    const days: string[] = [];
    for (let t = Date.parse(to); t >= Date.parse(from); t -= 864e5) days.push(new Date(t).toISOString().slice(0, 10));
    if (days.length > CANDIDATE_MAX_DAYS) return fail(set, 400, `เลือกช่วงได้ไม่เกิน ${CANDIDATE_MAX_DAYS} วัน`);
    try {
        // ทีละ 4 วัน ไม่ยิง HIS พร้อมกันทั้งเดือน · days เรียงใหม่ไปเก่า ผลจึงเรียงวันล่าสุดก่อน
        const perDay: Candidate[][] = [];
        for (let i = 0; i < days.length; i += 4) perDay.push(...await Promise.all(days.slice(i, i + 4).map(candidatesOn)));
        /*
          visit เดียวกันอาจขึ้นได้ 2 วัน: วันที่มา และวันถัดไปถ้ารับไว้แล้วสั่ง Troponin ทาง IPD (นับภายใน 1 วันหลังรับ)
          รวมเหลือแถวเดียวต่อ VN โดยเก็บรายที่สั่ง Troponin ครั้งแรกเร็วที่สุด แล้วเรียงตามเวลามาถึงล่าสุดก่อน
        */
        const byVn = new Map<string, Candidate>();
        const firstAt = (c: Candidate) => c.trop_first?.order_at ?? '9999';
        for (const c of perDay.flat()) {
            const cur = byVn.get(c.vn);
            if (!cur || firstAt(c) < firstAt(cur)) byVn.set(c.vn, c);
        }
        const when = (c: Candidate) => c.arrive_at ?? c.visit_date;
        const list = [...byVn.values()].sort((x, y) => when(y).localeCompare(when(x)));
        let opened = new Map<string, number>();
        if (list.length) {
            const rows = await nurse`SELECT case_id, vn FROM nste_cases WHERE vn IN ${nurse(list.map(c => c.vn))}`;
            opened = new Map(rows.map(r => [String(r.vn), Number(r.case_id)]));
        }
        return { success: true, data: list.map(c => ({ ...c, case_id: opened.get(c.vn) ?? null })) };
    } catch (e) {
        return serverError(set, 'candidates', e);
    }
};

/**
 * ดูรายละเอียดจาก HIS ของ visit ก่อนตัดสินใจเปิดเคส — อ่านอย่างเดียว ไม่สร้างเคส ไม่เขียนอะไร
 * เปิดได้เฉพาะ visit ที่เข้าเกณฑ์ (สั่ง Troponin หรือได้รหัส R07.4/I20.0/I21.4) กันใช้เป็นช่องดูประวัติผู้ป่วยทั่วไป
 */
export const previewNsteCandidate = async ({ params, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canNurse) return fail(set, 403, 'เฉพาะพยาบาลและ Case Manager');
    const vn = String((params as { vn?: string } | undefined)?.vn ?? '').trim();
    if (!/^\d{1,20}$/.test(vn)) return fail(set, 400, 'VN ไม่ถูกต้อง');
    try {
        const v = await visitForCase(vn);
        if (!v) return fail(set, 404, 'ไม่พบ visit นี้ใน HIS');
        if (v.trigger === 'manual') return fail(set, 403, 'visit นี้ไม่เข้าเกณฑ์ NSTE-CARE');
        const [c] = await nurse`SELECT case_id FROM nste_cases WHERE vn = ${vn}`;
        const his = await caseSnapshot({ hn: v.hn, vn: v.vn, an: v.an, visit_date: v.visit_date });
        return { success: true, data: { visit: v, case_id: c ? Number(c.case_id) : null, his } };
    } catch (e) {
        return serverError(set, 'preview', e);
    }
};

/** รายการเคสในช่วงวันที่มา พร้อมสถานะทุกขั้น */
export const listNsteCases = async ({ query, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canView) return fail(set, 403, 'ไม่มีสิทธิ์ดูข้อมูล NSTE-CARE');
    const from = String(query?.from ?? ''), to = String(query?.to ?? '');
    if (!ISO.test(from) || !ISO.test(to) || from > to) return fail(set, 400, 'ช่วงวันที่ไม่ถูกต้อง');
    if ((Date.parse(to) - Date.parse(from)) / 864e5 > 366) return fail(set, 400, 'เลือกช่วงได้ไม่เกิน 366 วัน');
    const status = query?.status;
    try {
        const cases = await nurse`
            SELECT c.case_id, c.hn, c.vn, c.an, TO_CHAR(c.visit_date, 'YYYY-MM-DD') AS visit_date,
                   TO_CHAR(c.arrive_at, 'YYYY-MM-DD HH24:MI') AS arrive_at, c.entry_point, c.initial_icd10, c.trigger_source, c.status,
                   c.opened_by_name, TO_CHAR(c.opened_at, 'YYYY-MM-DD HH24:MI') AS opened_at,
                   c.ack_by_name, TO_CHAR(c.ack_at, 'YYYY-MM-DD HH24:MI') AS ack_at,
                   TO_CHAR(c.closed_at, 'YYYY-MM-DD HH24:MI') AS closed_at,
                   COALESCE(json_object_agg(s.step_code, json_build_object('status', s.status, 'delay', s.delay_code))
                            FILTER (WHERE s.step_code IS NOT NULL), '{}') AS steps
            FROM nste_cases c
            LEFT JOIN nste_steps s ON s.case_id = c.case_id
            WHERE c.visit_date BETWEEN ${from} AND ${to}
              ${status && ['open', 'closed', 'cancelled'].includes(status) ? nurse`AND c.status = ${status}` : nurse``}
            GROUP BY c.case_id
            ORDER BY c.visit_date DESC, c.arrive_at DESC NULLS LAST, c.case_id DESC`;
        const names = await namesOf([...new Set(cases.map(c => String(c.hn)))]);
        return {
            success: true,
            data: cases.map(c => {
                const n = names.get(String(c.hn));
                return {
                    case_id: Number(c.case_id), hn: c.hn, vn: c.vn, an: c.an, visit_date: c.visit_date, arrive_at: c.arrive_at,
                    entry_point: c.entry_point, initial_icd10: c.initial_icd10, trigger_source: c.trigger_source, status: c.status,
                    opened_by_name: clean(c.opened_by_name), opened_at: c.opened_at,
                    ack_by_name: clean(c.ack_by_name), ack_at: c.ack_at, closed_at: c.closed_at,
                    patient_name: n?.name ?? null, sex: n?.sex ?? null,
                    steps: c.steps as Record<string, { status: StepStatus; delay: string | null }>,
                };
            }),
        };
    } catch (e) {
        return serverError(set, 'list', e);
    }
};

/** เปิดเคสจาก VN — สร้าง F1 (ลงทะเบียน) เสร็จทันที และ F2–F12 สถานะรอ */
export const openNsteCase = async ({ body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canNurse) return fail(set, 403, 'เฉพาะพยาบาลและ Case Manager');
    const vn = String((body as { vn?: unknown })?.vn ?? '').trim();
    if (!/^\d{6,20}$/.test(vn)) return fail(set, 400, 'VN ไม่ถูกต้อง');
    try {
        const ex = await nurse`SELECT case_id FROM nste_cases WHERE vn = ${vn} LIMIT 1`;
        if (ex.length) return { success: true, message: 'เคสนี้เปิดไว้แล้ว', data: { case_id: Number(ex[0].case_id), existed: true } };

        const v = await visitForCase(vn);
        if (!v) return fail(set, 404, 'ไม่พบ visit นี้ใน HIS');

        const now = nowLocal();
        const caseId = await nurse.begin(async tx => {
            const [c] = await tx`
                INSERT INTO nste_cases (hn, vn, an, visit_date, arrive_at, entry_point, initial_icd10, trigger_source,
                                        opened_by, opened_by_name)
                VALUES (${v.hn}, ${v.vn}, ${v.an}, ${v.visit_date}, ${v.arrive_at}, ${v.entry_point}, ${v.initial_icd10}, ${v.trigger},
                        ${a.info.username}, ${a.info.fullname})
                ON CONFLICT (vn) DO NOTHING
                RETURNING case_id`;
            if (!c) return null;
            const id = Number(c.case_id);
            for (const code of STEP_CODES) {
                const isF1 = code === 'F1';
                await tx`
                    INSERT INTO nste_steps (case_id, step_code, status, started_at, finished_at, responsible, responsible_name, updated_by, updated_by_name)
                    VALUES (${id}, ${code}, ${isF1 ? 'done' : 'pending'}, ${isF1 ? v.arrive_at : null}, ${isF1 ? now : null},
                            ${isF1 ? a.info.username : null}, ${isF1 ? a.info.fullname : null}, ${a.info.username}, ${a.info.fullname})`;
            }
            await tx`INSERT INTO nste_step_logs (case_id, step_code, action, snapshot, changed_by, changed_by_name)
                     VALUES (${id}, 'F1', 'open', ${tx.json({ vn: v.vn, trigger: v.trigger })}, ${a.info.username}, ${a.info.fullname})`;
            return id;
        });
        if (!caseId) {
            const again = await nurse`SELECT case_id FROM nste_cases WHERE vn = ${vn} LIMIT 1`;
            return { success: true, message: 'เคสนี้เปิดไว้แล้ว', data: { case_id: Number(again[0]?.case_id), existed: true } };
        }
        return { success: true, message: 'เปิดเคสแล้ว · แจ้ง Case Manager รับเคส', data: { case_id: caseId, existed: false } };
    } catch (e) {
        return serverError(set, 'open', e);
    }
};

const caseIdOf = (params: Ctx['params']) => {
    const id = Number(params?.id);
    return Number.isInteger(id) && id > 0 ? id : null;
};

/** Case Manager กดรับเคส (Alert-to-Acknowledge) */
export const ackNsteCase = async ({ params, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canCm) return fail(set, 403, 'เฉพาะ Case Manager');
    const id = caseIdOf(params);
    if (!id) return fail(set, 400, 'ไม่พบเคส');
    try {
        const r = await nurse`
            UPDATE nste_cases SET ack_by = ${a.info.username}, ack_by_name = ${a.info.fullname}, ack_at = now()
            WHERE case_id = ${id} AND ack_at IS NULL AND status = 'open'
            RETURNING case_id`;
        if (!r.length) return fail(set, 409, 'เคสนี้มีผู้รับแล้ว หรือปิดไปแล้ว');
        await nurse`INSERT INTO nste_step_logs (case_id, step_code, action, changed_by, changed_by_name)
                    VALUES (${id}, 'F1', 'ack', ${a.info.username}, ${a.info.fullname})`;
        return { success: true, message: 'รับเคสแล้ว' };
    } catch (e) {
        return serverError(set, 'ack', e);
    }
};

/** ปิด / ยกเลิก / เปิดเคสอีกครั้ง */
export const setNsteCaseStatus = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canCm) return fail(set, 403, 'เฉพาะ Case Manager');
    const id = caseIdOf(params);
    if (!id) return fail(set, 400, 'ไม่พบเคส');
    const b = (body ?? {}) as { action?: unknown; note?: unknown };
    const action = String(b.action ?? '');
    const note = String(b.note ?? '').trim().slice(0, 500) || null;
    const next = action === 'close' ? 'closed' : action === 'cancel' ? 'cancelled' : action === 'reopen' ? 'open' : null;
    if (!next) return fail(set, 400, 'คำสั่งไม่ถูกต้อง');
    if (next === 'cancelled' && !note) return fail(set, 400, 'กรุณาระบุเหตุผลที่ยกเลิกเคส');
    try {
        const r = next === 'open'
            ? await nurse`UPDATE nste_cases SET status = 'open', closed_by = NULL, closed_by_name = NULL, closed_at = NULL, close_note = ${note}
                          WHERE case_id = ${id} AND status <> 'open' RETURNING case_id`
            : await nurse`UPDATE nste_cases SET status = ${next}, closed_by = ${a.info.username}, closed_by_name = ${a.info.fullname},
                                 closed_at = now(), close_note = ${note}
                          WHERE case_id = ${id} AND status = 'open' RETURNING case_id`;
        if (!r.length) return fail(set, 409, 'สถานะเคสเปลี่ยนไปแล้ว กรุณาโหลดใหม่');
        await nurse`INSERT INTO nste_step_logs (case_id, step_code, action, snapshot, changed_by, changed_by_name)
                    VALUES (${id}, 'F12', ${action}, ${nurse.json({ note })}, ${a.info.username}, ${a.info.fullname})`;
        return { success: true, message: next === 'open' ? 'เปิดเคสอีกครั้งแล้ว' : next === 'closed' ? 'ปิดเคสแล้ว' : 'ยกเลิกเคสแล้ว' };
    } catch (e) {
        return serverError(set, 'status', e);
    }
};

interface StepRow {
    step_code: StepCode; status: StepStatus; started_at: string | null; finished_at: string | null;
    responsible_name: string | null; delay_code: string | null; delay_note: string | null;
    data: Record<string, unknown>; version: number; updated_by_name: string | null; updated_at: string | null;
}

/** ตัวชี้วัดของเคสนี้ (ค่าเป็นนาที/ชั่วโมง/วัน · null = ยังคำนวณไม่ได้ พร้อมบอกว่าขาดอะไร) */
const caseKpis = (c: { arrive_at: string | null; opened_at: string | null; ack_at: string | null }, steps: Record<string, StepRow>, snap: CaseSnapshot | null) => {
    const f2 = steps.F2?.data ?? {}, f5 = steps.F5?.data ?? {}, f7 = steps.F7?.data ?? {}, f9 = steps.F9?.data ?? {};
    const arrive = c.arrive_at;
    const trop0 = snap?.troponin[0] ?? null;
    const cagHours = (() => {
        const m = minutesDiff((f5.dx_at as string) ?? null, (f9.done_at as string) ?? null);
        return m === null ? null : Math.round(m / 6) / 10;
    })();
    const target = f5.cag_target === 'immediate_2h' ? 2 : f5.cag_target === 'early_24h' ? 24 : f5.cag_target === 'within_72h' ? 72 : null;
    const echoManual = f7.requested_date && f7.done_date
        ? Math.round((Date.parse(String(f7.done_date)) - Date.parse(String(f7.requested_date))) / 864e5) : null;
    const echoWait = echoManual ?? snap?.echo.find(e => e.wait_days !== null)?.wait_days ?? null;
    const tropTimes = snap?.troponin.filter(t => t.value_num !== null) ?? [];
    return {
        door_to_ecg_min: { value: minutesDiff(arrive, (f2.ecg_at as string) ?? null), target: 10, missing: f2.ecg_at ? null : 'กรอกเวลาทำ ECG ใน F2' },
        door_to_trop_min: { value: minutesDiff(arrive, trop0?.report_at ?? null), target: null, missing: trop0?.report_at ? null : 'ยังไม่มีผล Troponin' },
        alert_to_ack_min: { value: minutesDiff(c.opened_at, c.ack_at), target: null, missing: c.ack_at ? null : 'Case Manager ยังไม่รับเคส' },
        echo_wait_days: { value: echoWait, target: 5, missing: echoWait === null ? 'ยังไม่มีวันส่ง/วันตรวจ Echo' : null },
        dx_to_cag_hours: { value: cagHours, target, missing: cagHours === null ? 'ต้องมีเวลาวินิจฉัย (F5) และเวลาทำ CAG (F9)' : null },
        los_days: { value: snap?.admission?.los_days ?? null, target: null, missing: snap?.admission ? (snap.admission.los_days === null ? 'ยังไม่จำหน่าย' : null) : 'ไม่ได้นอนโรงพยาบาล' },
        adherence: {
            troponin_serial: tropTimes.length >= 2,
            dapt: !!(snap?.meds.aspirin.first_at && snap?.meds.p2y12.first_at),
            cag_on_time: cagHours !== null && target !== null ? cagHours <= target : null,
        },
    };
};

/** เคสเดียว: ข้อมูลเคส + ทุกขั้น + ข้อมูลจาก HIS + ตัวชี้วัด + สิทธิ์ */
export const getNsteCase = async ({ params, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canView) return fail(set, 403, 'ไม่มีสิทธิ์ดูข้อมูล NSTE-CARE');
    const id = caseIdOf(params);
    if (!id) return fail(set, 400, 'ไม่พบเคส');
    try {
        const [c] = await nurse`
            SELECT case_id, hn, vn, an, TO_CHAR(visit_date, 'YYYY-MM-DD') AS visit_date,
                   TO_CHAR(arrive_at, 'YYYY-MM-DD HH24:MI') AS arrive_at, entry_point, initial_icd10, trigger_source, status,
                   opened_by_name, TO_CHAR(opened_at, 'YYYY-MM-DD HH24:MI') AS opened_at,
                   ack_by_name, TO_CHAR(ack_at, 'YYYY-MM-DD HH24:MI') AS ack_at,
                   closed_by_name, TO_CHAR(closed_at, 'YYYY-MM-DD HH24:MI') AS closed_at, close_note
            FROM nste_cases WHERE case_id = ${id}`;
        if (!c) return fail(set, 404, 'ไม่พบเคส');
        const rows = await nurse`
            SELECT step_code, status, TO_CHAR(started_at, 'YYYY-MM-DD HH24:MI') AS started_at,
                   TO_CHAR(finished_at, 'YYYY-MM-DD HH24:MI') AS finished_at, responsible_name,
                   delay_code, delay_note, data, version, updated_by_name, TO_CHAR(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
            FROM nste_steps WHERE case_id = ${id}`;
        const steps: Record<string, StepRow> = {};
        for (const r of rows) {
            steps[String(r.step_code)] = {
                step_code: r.step_code, status: r.status, started_at: r.started_at, finished_at: r.finished_at,
                responsible_name: clean(r.responsible_name), delay_code: r.delay_code, delay_note: clean(r.delay_note),
                data: sanitizeData(r.data), version: Number(r.version), updated_by_name: clean(r.updated_by_name), updated_at: r.updated_at,
            };
        }
        const consult = await loadConsult(id);
        let snap: CaseSnapshot | null = null;
        let hisError: string | null = null;
        try {
            snap = await caseSnapshot({ hn: String(c.hn), vn: String(c.vn), an: c.an ? String(c.an) : null, visit_date: String(c.visit_date) });
        } catch (e) {
            console.error('NSTE HIS snapshot error:', e);
            hisError = 'ดึงข้อมูลจาก HIS ไม่สำเร็จ แสดงเฉพาะข้อมูลที่บันทึกไว้';
        }
        return {
            success: true,
            data: {
                case: { ...c, case_id: Number(c.case_id), opened_by_name: clean(c.opened_by_name), ack_by_name: clean(c.ack_by_name),
                        closed_by_name: clean(c.closed_by_name), close_note: clean(c.close_note) },
                steps, his: snap, his_error: hisError,
                consult: consult === 'missing' ? null : consult, consult_ready: consult !== 'missing',
                kpis: caseKpis(c as { arrive_at: string | null; opened_at: string | null; ack_at: string | null }, steps, snap),
                can: {
                    nurse: a.canNurse, cm: a.canCm, consult: a.canCm,
                    steps: Object.fromEntries(STEP_CODES.map(code => [code, canWriteStep(a, code)])),
                },
            },
        };
    } catch (e) {
        return serverError(set, 'get', e);
    }
};

/** ข้อความใน data ผ่าน sanitize ก่อนส่งออก (ช่องตัวเลือกเป็นค่าในรายการอยู่แล้ว) */
const sanitizeData = (d: unknown): Record<string, unknown> => {
    if (!d || typeof d !== 'object') return {};
    return Object.fromEntries(Object.entries(d as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' ? clean(v) : v]));
};

/** บันทึกขั้นตอน — ตรวจสิทธิ์ตามขั้น ตรวจข้อมูลตามนิยาม และกันเขียนทับด้วย version */
export const saveNsteStep = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a) return fail(set, 401, 'ไม่พบข้อมูลผู้ใช้');
    const id = caseIdOf(params);
    const code = params?.code;
    if (!id || !isStepCode(code)) return fail(set, 400, 'ไม่พบขั้นตอน');
    if (!canWriteStep(a, code)) return fail(set, 403, STEP_WRITER[code] === 'cm' ? 'ขั้นนี้บันทึกได้เฉพาะ Case Manager' : 'ไม่มีสิทธิ์บันทึก');

    const b = (body ?? {}) as Record<string, unknown>;
    const status = String(b.status ?? '');
    if (!(STEP_STATUS as readonly string[]).includes(status)) return fail(set, 400, 'สถานะไม่ถูกต้อง');
    const time = (v: unknown, label: string): string | null | Error => {
        if (v === null || v === undefined || v === '') return null;
        if (typeof v !== 'string' || !DT.test(v)) return new Error(`${label}: รูปแบบวันเวลาไม่ถูกต้อง`);
        return v.replace('T', ' ').slice(0, 16);
    };
    let startedAt = time(b.started_at, 'เวลาเริ่ม');
    let finishedAt = time(b.finished_at, 'เวลาเสร็จ');
    if (startedAt instanceof Error) return fail(set, 400, startedAt.message);
    if (finishedAt instanceof Error) return fail(set, 400, finishedAt.message);
    const now = nowLocal();
    if ((startedAt && startedAt > now) || (finishedAt && finishedAt > now)) return fail(set, 400, 'เวลาต้องไม่เกินเวลาปัจจุบัน');
    if (status === 'in_progress' && !startedAt) startedAt = now;
    if (status === 'done' && !finishedAt) finishedAt = now;
    if (startedAt && finishedAt && finishedAt < startedAt) return fail(set, 400, 'เวลาเสร็จต้องไม่ก่อนเวลาเริ่ม');

    const delay = b.delay_code ? String(b.delay_code) : null;
    if (delay && !DELAY_CODES[delay]) return fail(set, 400, 'รหัสสาเหตุความล่าช้าไม่ถูกต้อง');
    const delayNote = String(b.delay_note ?? '').trim().slice(0, 300) || null;
    if (delay === 'D99' && !delayNote) return fail(set, 400, 'D99 ต้องระบุสาเหตุ');
    if (status === 'cancelled' && !delayNote && !delay) return fail(set, 400, 'ยกเลิกขั้นนี้ต้องระบุเหตุผล (รหัสล่าช้าหรือหมายเหตุ)');

    const data = cleanStepData(code, b.data);
    if (data instanceof Error) return fail(set, 400, data.message);
    const version = Number(b.version);

    try {
        const result = await nurse.begin(async tx => {
            const [cur] = await tx`
                SELECT s.*, c.status AS case_status FROM nste_steps s JOIN nste_cases c ON c.case_id = s.case_id
                WHERE s.case_id = ${id} AND s.step_code = ${code} FOR UPDATE OF s`;
            if (!cur) return { err: 404, msg: 'ไม่พบเคสหรือขั้นตอน' } as const;
            if (cur.case_status !== 'open' && !a.isAdmin) return { err: 409, msg: 'เคสปิดแล้ว ต้องเปิดเคสอีกครั้งก่อนแก้ไข' } as const;
            if (Number.isFinite(version) && Number(cur.version) !== version) {
                return { err: 409, msg: `มีผู้แก้ไขขั้นนี้ก่อนหน้า (${cur.updated_by_name ?? ''}) กรุณาโหลดใหม่` } as const;
            }
            await tx`INSERT INTO nste_step_logs (case_id, step_code, action, snapshot, changed_by, changed_by_name)
                     VALUES (${id}, ${code}, 'update', ${tx.json({
                         status: cur.status, started_at: cur.started_at, finished_at: cur.finished_at, responsible: cur.responsible,
                         delay_code: cur.delay_code, delay_note: cur.delay_note, data: cur.data, version: cur.version,
                     } as never)}, ${a.info.username}, ${a.info.fullname})`;
            const [u] = await tx`
                UPDATE nste_steps SET status = ${status}, started_at = ${startedAt}, finished_at = ${finishedAt},
                       responsible = ${a.info.username}, responsible_name = ${a.info.fullname},
                       delay_code = ${delay}, delay_note = ${delayNote}, data = ${tx.json(data as never)},
                       version = version + 1, updated_by = ${a.info.username}, updated_by_name = ${a.info.fullname}, updated_at = now()
                WHERE case_id = ${id} AND step_code = ${code}
                RETURNING version`;
            return { version: Number(u.version) } as const;
        });
        const r = result as { err?: number; msg?: string; version?: number };
        if (r.err) return fail(set, r.err, r.msg ?? 'บันทึกไม่สำเร็จ');
        return { success: true, message: `บันทึก ${code} แล้ว`, data: { version: r.version } };
    } catch (e) {
        return serverError(set, 'save step', e);
    }
};

/* ---------- แบบบันทึกการให้คำปรึกษา-ผลการทำหัตถการ (1 เคส = 1 ฉบับ) ---------- */

const CONSULT_NOT_READY = 'ยังไม่ได้ติดตั้งตารางแบบบันทึกการให้คำปรึกษา (ต้องรัน sql/2026-12-17_nste_consult.sql)';

/** ฉบับของเคส · null = ยังไม่เคยบันทึก · 'missing' = ยังไม่ได้รัน SQL (หน้าเคสอื่น ๆ ยังใช้ได้ตามปกติ) */
const loadConsult = async (id: number) => {
    try {
        const [r] = await nurse`
            SELECT data, version, created_by_name, TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
                   updated_by_name, TO_CHAR(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
            FROM nste_consult_forms WHERE case_id = ${id}`;
        if (!r) return null;
        return {
            data: sanitizeData(r.data), version: Number(r.version),
            created_by_name: clean(r.created_by_name), created_at: r.created_at,
            updated_by_name: clean(r.updated_by_name), updated_at: r.updated_at,
        };
    } catch (e) {
        if (missingSchema(e)) return 'missing' as const;
        throw e;
    }
};

/** บันทึกแบบให้คำปรึกษา — Case Manager/แอดมิน · version 0 = ฉบับแรก · กันเขียนทับด้วย version */
export const saveNsteConsult = async ({ params, body, set, user }: Ctx) => {
    const a = await access(user);
    if (!a) return fail(set, 401, 'ไม่พบข้อมูลผู้ใช้');
    if (!a.canCm) return fail(set, 403, 'แบบบันทึกนี้บันทึกได้เฉพาะ Case Manager');
    const id = caseIdOf(params);
    if (!id) return fail(set, 400, 'ไม่พบเคส');
    const b = (body ?? {}) as Record<string, unknown>;
    const data = cleanConsult(b.data);
    if (data instanceof Error) return fail(set, 400, data.message);
    const version = Number(b.version ?? 0);
    if (!Number.isInteger(version) || version < 0) return fail(set, 400, 'version ไม่ถูกต้อง');

    try {
        const result = await nurse.begin(async tx => {
            const [c] = await tx`SELECT status FROM nste_cases WHERE case_id = ${id} FOR UPDATE`;
            if (!c) return { err: 404, msg: 'ไม่พบเคส' } as const;
            if (c.status !== 'open' && !a.isAdmin) return { err: 409, msg: 'เคสปิดแล้ว ต้องเปิดเคสอีกครั้งก่อนแก้ไข' } as const;
            const [cur] = await tx`SELECT * FROM nste_consult_forms WHERE case_id = ${id} FOR UPDATE`;
            const conflict = (who: unknown) => ({ err: 409, msg: `มีผู้แก้ไขแบบบันทึกนี้ก่อนหน้า (${who ?? ''}) กรุณาโหลดใหม่` } as const);
            if (!cur) {
                if (version !== 0) return conflict('');
                const [u] = await tx`
                    INSERT INTO nste_consult_forms (case_id, data, created_by, created_by_name, updated_by, updated_by_name)
                    VALUES (${id}, ${tx.json(data as never)}, ${a.info.username}, ${a.info.fullname}, ${a.info.username}, ${a.info.fullname})
                    RETURNING version`;
                return { version: Number(u.version) } as const;
            }
            if (Number(cur.version) !== version) return conflict(cur.updated_by_name);
            await tx`INSERT INTO nste_step_logs (case_id, step_code, action, snapshot, changed_by, changed_by_name)
                     VALUES (${id}, 'CONS', 'update', ${tx.json({ data: cur.data, version: cur.version } as never)}, ${a.info.username}, ${a.info.fullname})`;
            const [u] = await tx`
                UPDATE nste_consult_forms SET data = ${tx.json(data as never)}, version = version + 1,
                       updated_by = ${a.info.username}, updated_by_name = ${a.info.fullname}, updated_at = now()
                WHERE case_id = ${id} RETURNING version`;
            return { version: Number(u.version) } as const;
        });
        const r = result as { err?: number; msg?: string; version?: number };
        if (r.err) return fail(set, r.err, r.msg ?? 'บันทึกไม่สำเร็จ');
        return { success: true, message: 'บันทึกแบบให้คำปรึกษาแล้ว', data: { version: r.version } };
    } catch (e) {
        if (missingSchema(e)) { set.status = 503; return { success: false, ready: false, message: CONSULT_NOT_READY }; }
        return serverError(set, 'save consult', e);
    }
};

/* ---------- Dashboard วิเคราะห์เวลาในกระบวนการ ---------- */

/**
 * หนึ่งแถวต่อเคส: ช่วงเวลา (นาที) ของทุกช่วงในเส้นทางผู้ป่วย + เวลาที่ใช้ในแต่ละขั้น F + รหัสล่าช้า + ตัวชี้วัดการดูแลตามแนวทาง
 * หน้าจอรวมผล (มัธยฐาน/เปอร์เซ็นไทล์/ร้อยละเกินเป้า) และกรองเองตามจุดรับ ความเสี่ยง ช่วงเวลาที่มาถึง
 * ค่าเวลาที่ติดลบ (บันทึกเวลาย้อนผิดลำดับ) ตัดทิ้งเป็น null ไม่นำไปคำนวณ
 */
export const nsteAnalytics = async ({ query, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canView) return fail(set, 403, 'ไม่มีสิทธิ์ดูข้อมูล NSTE-CARE');
    const from = String(query?.from ?? ''), to = String(query?.to ?? '');
    if (!ISO.test(from) || !ISO.test(to) || from > to) return fail(set, 400, 'ช่วงวันที่ไม่ถูกต้อง');
    if ((Date.parse(to) - Date.parse(from)) / 864e5 > 366) return fail(set, 400, 'เลือกช่วงได้ไม่เกิน 366 วัน');
    try {
        const cases = await nurse`
            SELECT case_id, hn, vn, an, TO_CHAR(visit_date, 'YYYY-MM-DD') AS visit_date,
                   TO_CHAR(arrive_at, 'YYYY-MM-DD HH24:MI') AS arrive_at, entry_point, status,
                   TO_CHAR(opened_at, 'YYYY-MM-DD HH24:MI') AS opened_at, TO_CHAR(ack_at, 'YYYY-MM-DD HH24:MI') AS ack_at,
                   TO_CHAR(closed_at, 'YYYY-MM-DD HH24:MI') AS closed_at
            FROM nste_cases WHERE visit_date BETWEEN ${from} AND ${to}
            ORDER BY visit_date, arrive_at NULLS LAST, case_id`;
        const ids = cases.map(c => Number(c.case_id));
        const steps = ids.length ? await nurse`
            SELECT case_id, step_code, status, TO_CHAR(started_at, 'YYYY-MM-DD HH24:MI') AS started_at,
                   TO_CHAR(finished_at, 'YYYY-MM-DD HH24:MI') AS finished_at, delay_code, data
            FROM nste_steps WHERE case_id IN ${nurse(ids)}` : [];
        const stepsOf = new Map<number, Record<string, { status: StepStatus; started_at: string | null; finished_at: string | null; delay_code: string | null; data: Record<string, unknown> }>>();
        for (const r of steps) {
            const id = Number(r.case_id);
            if (!stepsOf.has(id)) stepsOf.set(id, {});
            stepsOf.get(id)![String(r.step_code)] = {
                status: r.status as StepStatus, started_at: r.started_at, finished_at: r.finished_at,
                delay_code: r.delay_code, data: (r.data ?? {}) as Record<string, unknown>,
            };
        }
        /* แบบบันทึกให้คำปรึกษา (ยังไม่รัน SQL = ไม่มี ไม่ทำให้ Dashboard ใช้ไม่ได้) */
        const consultOf = new Map<number, ReturnType<typeof consultSummary>>();
        let consultReady = true;
        if (ids.length) {
            try {
                for (const r of await nurse`SELECT case_id, data FROM nste_consult_forms WHERE case_id IN ${nurse(ids)}`)
                    consultOf.set(Number(r.case_id), consultSummary(r.data as Record<string, unknown>));
            } catch (e) {
                if (!missingSchema(e)) throw e;
                consultReady = false;
            }
        }
        const hisBy = await analyticsHis(cases.map(c => ({
            case_id: Number(c.case_id), hn: String(c.hn), vn: String(c.vn), an: c.an ? String(c.an) : null, visit_date: String(c.visit_date),
        })));

        const pos = (m: number | null) => (m === null || m < 0 ? null : m);
        const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
        const rows = cases.map(c => {
            const id = Number(c.case_id);
            const st = stepsOf.get(id) ?? {};
            const d = (k: StepCode) => st[k]?.data ?? {};
            const h = hisBy.get(id);
            const arrive: string | null = c.arrive_at ?? null;
            const t0 = h?.trop[0] ?? null, t1 = h?.trop[1] ?? null;
            const dxAt = str(d('F5').dx_at);
            const cagTarget = str(d('F5').cag_target);
            const f7 = d('F7');
            const echoMin = str(f7.requested_date) && str(f7.done_date)
                ? (Date.parse(String(f7.done_date)) - Date.parse(String(f7.requested_date))) / 60000 : null;
            const stepInfo: Record<string, { status: StepStatus; delay: string | null; dur: number | null }> = {};
            for (const k of STEP_CODES) {
                const s = st[k];
                stepInfo[k] = s
                    ? { status: s.status, delay: s.delay_code, dur: s.status === 'done' ? pos(minutesDiff(s.started_at, s.finished_at)) : null }
                    : { status: 'pending', delay: null, dur: null };
            }
            return {
                case_id: id, hn: c.hn, visit_date: c.visit_date, arrive_at: arrive, entry_point: c.entry_point, status: c.status,
                risk_level: str(d('F5').risk_level), cag_target: cagTarget, dx_at: dxAt,
                opened_at: c.opened_at ?? null, ack_at: c.ack_at ?? null, closed_at: c.closed_at ?? null,
                trop_count: h?.trop_count ?? 0, trop_done: !!t0,
                consult: consultOf.get(id) ?? null,
                final_dx: str(d('F12').final_dx), disposition: str(d('F10').disposition),
                /** ช่วงเวลาเป็นนาที */
                iv: {
                    door_ecg: pos(minutesDiff(arrive, str(d('F2').ecg_at))),
                    door_open: pos(minutesDiff(arrive, c.opened_at)),
                    open_ack: pos(minutesDiff(c.opened_at, c.ack_at)),
                    door_trop_order: pos(minutesDiff(arrive, t0?.order_at ?? null)),
                    trop_tat: pos(minutesDiff(t0?.order_at ?? null, t0?.report_at ?? null)),
                    door_trop_result: pos(minutesDiff(arrive, t0?.report_at ?? null)),
                    trop_repeat: pos(minutesDiff(t0?.order_at ?? null, t1?.order_at ?? null)),
                    door_aspirin: pos(minutesDiff(arrive, h?.meds.aspirin ?? null)),
                    door_anticoag: pos(minutesDiff(arrive, h?.meds.anticoag ?? null)),
                    door_p2y12: pos(minutesDiff(arrive, h?.meds.p2y12 ?? null)),
                    door_dx: pos(minutesDiff(arrive, dxAt)),
                    consult_reply: pos(minutesDiff(str(d('F6').sent_at), str(d('F6').replied_at))),
                    echo_wait: echoMin !== null && echoMin >= 0 ? echoMin : null,
                    dx_cag: pos(minutesDiff(dxAt, str(d('F9').done_at))),
                    door_discharge: pos(minutesDiff(arrive, h?.discharge_at ?? null)),
                },
                steps: stepInfo,
                care: {
                    trop_serial: (h?.trop_count ?? 0) >= 2,
                    aspirin: !!h?.meds.aspirin, p2y12: !!h?.meds.p2y12, anticoag: !!h?.meds.anticoag,
                    statin: !!h?.meds.statin, beta_blocker: !!h?.meds.beta_blocker, acei_arb: !!h?.meds.acei_arb,
                    echo_done: !!str(f7.done_date),
                    cag_done: !!str(d('F9').done_at),
                    follow_attended: str(d('F12').attended),
                },
            };
        });
        return { success: true, data: { from, to, delay_codes: DELAY_CODES, consult_ready: consultReady, rows } };
    } catch (e) {
        return serverError(set, 'analytics', e);
    }
};

/**
 * เทียบหลายปีงบประมาณ (ต.ค.–ก.ย.) — สรุปรายเดือนจากฐาน nurse อย่างเดียว ไม่เรียก HIS (เร็วแม้เลือกหลายปี)
 * ตัวชี้วัดที่ต้องใช้ HIS (Troponin, ยา) ดูได้ใน Dashboard ช่วงวันที่ปกติ
 * ใช้ index: nste_cases (visit_date) · nste_steps (case_id, step_code) · nste_consult_forms (case_id)
 */
export const nsteAnalyticsYears = async ({ query, set, user }: Ctx) => {
    const a = await access(user);
    if (!a?.canView) return fail(set, 403, 'ไม่มีสิทธิ์ดูข้อมูล NSTE-CARE');
    const years = Math.min(10, Math.max(2, Math.trunc(Number(query?.years ?? 5)) || 5));
    const now = new Date();
    /** ปีงบ (ค.ศ. ปลายปี) ปัจจุบัน: ต.ค. ขึ้นปีงบใหม่ */
    const fyNow = now.getMonth() >= 9 ? now.getFullYear() + 1 : now.getFullYear();
    const from = `${fyNow - years}-10-01`;
    const to = `${fyNow}-09-30`;

    const run = (withConsult: boolean) => nurse`
        WITH c AS (
            SELECT c.case_id, c.visit_date, c.entry_point,
                   (EXTRACT(YEAR FROM c.visit_date + INTERVAL '3 month'))::int + 543 AS fy,
                   TO_CHAR(c.visit_date, 'YYYY-MM') AS ym,
                   c.arrive_at, c.opened_at::timestamp AS opened_at, c.ack_at::timestamp AS ack_at,
                   NULLIF(f2.data->>'ecg_at', '')::timestamp AS ecg_at,
                   f5.data->>'risk_level' AS risk, f5.data->>'cag_target' AS cag_target,
                   NULLIF(f5.data->>'dx_at', '')::timestamp AS dx_at,
                   NULLIF(f6.data->>'sent_at', '')::timestamp AS sent_at, NULLIF(f6.data->>'replied_at', '')::timestamp AS replied_at,
                   NULLIF(f9.data->>'done_at', '')::timestamp AS cag_at,
                   f12.data->>'attended' AS attended, f12.data->>'final_dx' AS final_dx,
                   ${withConsult ? nurse`cf.data` : nurse`NULL::jsonb`} AS cons
            FROM nste_cases c
            LEFT JOIN nste_steps f2 ON f2.case_id = c.case_id AND f2.step_code = 'F2'
            LEFT JOIN nste_steps f5 ON f5.case_id = c.case_id AND f5.step_code = 'F5'
            LEFT JOIN nste_steps f6 ON f6.case_id = c.case_id AND f6.step_code = 'F6'
            LEFT JOIN nste_steps f9 ON f9.case_id = c.case_id AND f9.step_code = 'F9'
            LEFT JOIN nste_steps f12 ON f12.case_id = c.case_id AND f12.step_code = 'F12'
            ${withConsult ? nurse`LEFT JOIN nste_consult_forms cf ON cf.case_id = c.case_id` : nurse``}
            WHERE c.status <> 'cancelled' AND c.visit_date BETWEEN ${from}::date AND ${to}::date
        ),
        m AS (
            SELECT c.*,
                   NULLIF(GREATEST(EXTRACT(EPOCH FROM (ecg_at - arrive_at)) / 60, -1), -1) AS ecg_min,
                   NULLIF(GREATEST(EXTRACT(EPOCH FROM (ack_at - opened_at)) / 60, -1), -1) AS ack_min,
                   NULLIF(GREATEST(EXTRACT(EPOCH FROM (dx_at - arrive_at)) / 60, -1), -1) AS dx_min,
                   NULLIF(GREATEST(EXTRACT(EPOCH FROM (replied_at - sent_at)) / 60, -1), -1) AS reply_min,
                   NULLIF(GREATEST(EXTRACT(EPOCH FROM (cag_at - dx_at)) / 60, -1), -1) AS cag_min,
                   CASE cag_target WHEN 'immediate_2h' THEN 120 WHEN 'early_24h' THEN 1440 WHEN 'within_72h' THEN 4320 END AS cag_goal,
                   risk IN ('high', 'very_high') AS high,
                   EXISTS (SELECT 1 FROM jsonb_object_keys(COALESCE(cons, '{}'::jsonb)) k
                           WHERE left(k, 4) = 'pci_' OR left(k, 5) = 'poba_') AS revasc
            FROM c
        )
        SELECT fy, ym,
               COUNT(*)::int AS cases,
               COUNT(*) FILTER (WHERE entry_point = 'ER')::int AS er,
               COUNT(*) FILTER (WHERE high)::int AS high,
               COUNT(*) FILTER (WHERE risk IS NULL)::int AS no_risk,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY ecg_min)::float8 AS ecg_med,
               COUNT(ecg_min)::int AS ecg_n, COUNT(*) FILTER (WHERE ecg_min <= 10)::int AS ecg_ok,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY ack_min)::float8 AS ack_med,
               COUNT(ack_min)::int AS ack_n, COUNT(*) FILTER (WHERE ack_min <= 30)::int AS ack_ok,
               COUNT(dx_min)::int AS dx_n, COUNT(*) FILTER (WHERE dx_min <= 360)::int AS dx_ok,
               COUNT(reply_min)::int AS reply_n, COUNT(*) FILTER (WHERE reply_min <= 60)::int AS reply_ok,
               COUNT(*) FILTER (WHERE cag_min IS NOT NULL AND cag_goal IS NOT NULL)::int AS cag_n,
               COUNT(*) FILTER (WHERE cag_min <= cag_goal)::int AS cag_ok,
               COUNT(*) FILTER (WHERE high AND cag_at IS NOT NULL)::int AS high_cag,
               COUNT(*) FILTER (WHERE cons IS NOT NULL)::int AS consult,
               COUNT(*) FILTER (WHERE high AND cons IS NOT NULL)::int AS high_consult,
               COUNT(*) FILTER (WHERE cons->>'decision' = 'consent')::int AS consent,
               COUNT(*) FILTER (WHERE cons->>'decision' = 'refuse')::int AS refuse,
               COUNT(*) FILTER (WHERE cons->>'decision' = 'pending')::int AS pending,
               COUNT(*) FILTER (WHERE revasc)::int AS revasc,
               COUNT(*) FILTER (WHERE (cons->>'plan_cabg')::boolean IS TRUE)::int AS cabg,
               COUNT(*) FILTER (WHERE attended IN ('yes', 'no'))::int AS fu_n,
               COUNT(*) FILTER (WHERE attended = 'yes')::int AS fu_ok
        FROM m
        GROUP BY GROUPING SETS ((fy, ym), (fy))
        ORDER BY fy, ym NULLS FIRST`;

    try {
        let consultReady = true;
        let rows;
        try { rows = await run(true); } catch (e) {
            if (!missingSchema(e)) throw e;
            consultReady = false;
            rows = await run(false);
        }
        const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
        const fys = new Map<number, { fy: number; total: Record<string, number | null>; months: Record<string, number | null | string>[] }>();
        for (let fy = fyNow - years + 1; fy <= fyNow; fy++) fys.set(fy + 543, { fy: fy + 543, total: { cases: 0 }, months: [] });
        for (const r of rows) {
            const { fy, ym, ...rest } = r as Record<string, unknown>;
            const y = fys.get(Number(fy));
            if (!y) continue;
            const vals = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, num(v)]));
            if (ym === null) y.total = vals; else y.months.push({ ym: String(ym), ...vals });
        }
        return { success: true, data: { years: [...fys.values()], consult_ready: consultReady, from, to } };
    } catch (e) {
        if (missingSchema(e)) { set.status = 503; return { success: false, message: 'ยังไม่ได้ติดตั้งตาราง NSTE-CARE' }; }
        return serverError(set, 'analytics years', e);
    }
};
