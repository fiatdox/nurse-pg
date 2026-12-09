import type { Context } from 'elysia';
import type { RowDataPacket } from 'mysql2/promise';
import { his, nurse } from '../db';
import { resolveActor, toLocalDate } from '../utils/nursingRecord';
import { fmtLocal } from '../utils/recordIntegrity';

/**
 * แบบบันทึก OPD งานโภชนาการ — เลือกวันที่ + HN → หา visit ใน HIS → ดึงข้อมูลตั้งต้นมาใส่ฟอร์ม → บันทึกในฐาน nurse
 *
 * ข้อมูลจาก HIS (อ่านอย่างเดียว)
 * - ชื่อ อายุ เพศ: patient
 * - น้ำหนัก ส่วนสูง BMI BP ชีพจร: opdscreen ของ visit
 * - Dx: ovstdiag ของ visit · คลินิก: kskdepartment ของ ovst.main_dep
 * - ค่าแลป: ผลล่าสุดของ HN ภายใน LAB_LOOKBACK_DAYS วันก่อนถึงวันที่มา (รายการแลปเดียวกันมีหลายรหัสใน HIS)
 * - โรคประจำตัว (U/D): เดาจากรหัส ICD-10 ของ HN ย้อนหลัง UD_LOOKBACK_YEARS ปี ให้ผู้บันทึกแก้เอง
 */

type Row = Record<string, unknown>;

export const LAB_LOOKBACK_DAYS = 180;
const UD_LOOKBACK_YEARS = 2;

/** รหัส lab_items ของ HOSxP ต่อรายการ (ตรวจจากรายการที่ใช้จริง ก.ย.–ธ.ค. 2569) */
export const LAB_CODES: Record<string, number[]> = {
    hba1c: [116, 906],
    fbs: [879, 1481, 125, 91, 915, 772, 1491],
    tg: [107, 885, 1496],
    ldl: [4, 889],
    chol: [105, 883, 1495],
    hdl: [106, 887, 1484],
    egfr: [1571, 1859],
    bun: [89, 1489],
    cr: [90, 1671, 881, 1490, 1218],
    uric: [108, 895, 1497],
    ast: [102, 891, 1494],
    alt: [101, 893, 1493],
};
const LAB_KEY_OF = new Map<number, string>(Object.entries(LAB_CODES).flatMap(([k, codes]) => codes.map(c => [c, k] as [number, string])));

export const UD_KEYS = ['ht', 'dlp', 'dmt1', 'dmt2', 'ckd', 'heart', 'gout', 'other'] as const;

/** ICD-10 3 หลัก → โรคประจำตัว */
const udOf = (c3: string): string | null => {
    const c = c3.toUpperCase();
    const n = Number(c.slice(1));
    if (c[0] === 'I' && n >= 10 && n <= 15) return 'ht';
    if (c === 'E78') return 'dlp';
    if (c === 'E10') return 'dmt1';
    if (c === 'E11' || c === 'E14') return 'dmt2';
    if (c === 'N18') return 'ckd';
    if (c[0] === 'I' && ((n >= 5 && n <= 9) || (n >= 20 && n <= 25) || (n >= 34 && n <= 38) || n === 42 || n === 48 || n === 50)) return 'heart';
    if (c === 'M10') return 'gout';
    return null;
};
/** โรคอื่นๆ ที่ฟอร์มยกตัวอย่าง (ตับ มะเร็ง สมองเสื่อม) */
const otherOf = (c3: string): string | null => {
    const c = c3.toUpperCase();
    const n = Number(c.slice(1));
    if ((c[0] === 'K' && n >= 70 && n <= 77) || c === 'B18') return 'โรคตับ';
    if (c[0] === 'C' && n <= 97) return 'มะเร็ง';
    if (['F00', 'F01', 'F02', 'F03', 'G30'].includes(c)) return 'สมองเสื่อม';
    return null;
};

const NOT_READY = { success: false, ready: false, message: 'ฐานข้อมูลยังไม่พร้อม (ต้องรัน sql/2026-12-09_nutrition_opd.sql)' };
const notReady = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code));
const fail = (set: Context['set'], status: number, message: string) => { set.status = status; return { success: false, message }; };
const serverError = (set: Context['set'], label: string, error: unknown) => {
    if (notReady(error)) { set.status = 503; return NOT_READY; }
    console.error(`Nutrition OPD ${label} error:`, error);
    set.status = 500;
    return { success: false, message: 'Internal Server Error' };
};

const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** HN ใน HOSxP เป็นตัวเลข 9 หลัก เติม 0 ข้างหน้าให้ */
const normHn = (v: unknown) => {
    const s = String(v ?? '').trim();
    return /^\d{1,9}$/.test(s) ? s.padStart(9, '0') : s.slice(0, 20);
};
const dateOnly = (v: unknown) => fmtLocal(v)?.slice(0, 10) ?? null;
const text = (v: unknown, max: number) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const num = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
};
const pos = (v: unknown) => (v !== null && v !== undefined && Number(v) > 0 ? Number(v) : null);
const ageAt = (birthday: unknown, at: string) => {
    const b = toLocalDate(birthday);
    if (!b) return null;
    const d = new Date(`${at}T00:00:00`);
    let y = d.getFullYear() - b.getFullYear();
    if (d.getMonth() < b.getMonth() || (d.getMonth() === b.getMonth() && d.getDate() < b.getDate())) y--;
    return y >= 0 && y < 150 ? y : null;
};

/** visit ของ HN ในวันที่เลือก */
export const getOpdVisits = async ({ query, set }: Context) => {
    const q = (query ?? {}) as Row;
    const hn = normHn(q.hn);
    const date = String(q.date ?? '');
    if (!hn) return fail(set, 400, 'กรุณาระบุ HN');
    if (!ISO.test(date)) return fail(set, 400, 'รูปแบบวันที่ต้องเป็น YYYY-MM-DD');
    try {
        const [pt] = await his.execute<RowDataPacket[]>(
            `SELECT CONCAT(COALESCE(pname,''), COALESCE(fname,''), ' ', COALESCE(lname,'')) AS name, sex, birthday FROM patient WHERE hn = ? LIMIT 1`, [hn]);
        if (!pt.length) return fail(set, 404, `ไม่พบ HN ${hn} ใน HIS`);
        const [visits] = await his.execute<RowDataPacket[]>(
            `SELECT o.vn, o.vstdate, o.vsttime, o.an, o.main_dep, k.department AS clinic
             FROM ovst o LEFT JOIN kskdepartment k ON k.depcode = o.main_dep
             WHERE o.hn = ? AND o.vstdate = ?
             ORDER BY o.vsttime`, [hn, date]);
        const vns = visits.map(v => String(v.vn));
        let recorded = new Map<string, number>();
        if (vns.length) {
            try {
                const ex = await nurse`SELECT id, vn FROM nutrition_opd_records WHERE vn IN ${nurse(vns)} AND is_deleted IS NOT TRUE`;
                recorded = new Map(ex.map(r => [String(r.vn), Number(r.id)]));
            } catch (e) { if (!notReady(e)) throw e; }
        }
        return {
            success: true,
            patient: { hn, name: String(pt[0].name ?? '').trim(), sex: pt[0].sex === '1' ? 'ชาย' : pt[0].sex === '2' ? 'หญิง' : null, age_y: ageAt(pt[0].birthday, date) },
            data: visits.map(v => ({
                vn: String(v.vn), vstdate: dateOnly(v.vstdate), vsttime: v.vsttime ? String(v.vsttime).slice(0, 5) : null,
                an: v.an ? String(v.an) : null, clinic: v.clinic ? String(v.clinic) : null,
                record_id: recorded.get(String(v.vn)) ?? null,
            })),
        };
    } catch (error) {
        return serverError(set, 'visits', error);
    }
};

/** ข้อมูลตั้งต้นของ visit จาก HIS สำหรับเติมฟอร์ม */
export const getOpdPrefill = async ({ params, set }: Context) => {
    const vn = String((params as { vn?: string }).vn ?? '').trim();
    if (!vn || vn.length > 20) return fail(set, 400, 'กรุณาระบุ VN');
    try {
        const [v] = await his.execute<RowDataPacket[]>(
            `SELECT o.vn, o.hn, o.vstdate, o.vsttime, k.department AS clinic,
                    CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS name, p.sex, p.birthday,
                    s.bw, s.height, s.bmi, s.bps, s.bpd, s.pulse
             FROM ovst o
             LEFT JOIN patient p ON p.hn = o.hn
             LEFT JOIN kskdepartment k ON k.depcode = o.main_dep
             LEFT JOIN opdscreen s ON s.vn = o.vn
             WHERE o.vn = ? LIMIT 1`, [vn]);
        if (!v.length) return fail(set, 404, 'ไม่พบ visit นี้ใน HIS');
        const r = v[0];
        const hn = String(r.hn);
        const vstdate = dateOnly(r.vstdate)!;

        const [dx] = await his.execute<RowDataPacket[]>(
            `SELECT d.icd10, d.diagtype, i.name FROM ovstdiag d LEFT JOIN icd101 i ON i.code = d.icd10
             WHERE d.vn = ? ORDER BY d.diagtype, d.icd10`, [vn]);

        const codes = [...LAB_KEY_OF.keys()];
        const [lab] = await his.query<RowDataPacket[]>(
            `SELECT o.lab_items_code, o.lab_order_result, h.order_date, h.lab_order_number, i.lab_items_name, i.lab_items_unit
             FROM lab_head h
             JOIN lab_order o ON o.lab_order_number = h.lab_order_number
             LEFT JOIN lab_items i ON i.lab_items_code = o.lab_items_code
             WHERE h.hn = ? AND h.order_date BETWEEN DATE_SUB(?, INTERVAL ${LAB_LOOKBACK_DAYS} DAY) AND ?
               AND o.lab_items_code IN (?) AND o.lab_order_result IS NOT NULL AND TRIM(o.lab_order_result) <> ''
             ORDER BY h.order_date DESC, h.lab_order_number DESC`, [hn, vstdate, vstdate, codes]);
        const labs: Record<string, { value: string; date: string | null; item: string; unit: string | null }> = {};
        for (const l of lab) {
            const key = LAB_KEY_OF.get(Number(l.lab_items_code));
            if (!key || labs[key]) continue;
            labs[key] = {
                value: String(l.lab_order_result).trim().slice(0, 40),
                date: dateOnly(l.order_date),
                item: String(l.lab_items_name ?? ''),
                unit: l.lab_items_unit ? String(l.lab_items_unit) : null,
            };
        }

        const [hist] = await his.execute<RowDataPacket[]>(
            `SELECT DISTINCT LEFT(icd10, 3) AS c FROM ovstdiag
             WHERE hn = ? AND vstdate BETWEEN DATE_SUB(?, INTERVAL ${UD_LOOKBACK_YEARS} YEAR) AND ?`, [hn, vstdate, vstdate]);
        const ud = new Set<string>(), other = new Set<string>();
        for (const h of hist) {
            const c = String(h.c ?? '');
            const u = udOf(c); if (u) ud.add(u);
            const o = otherOf(c); if (o) other.add(o);
        }
        if (other.size) ud.add('other');

        let record_id: number | null = null;
        try {
            const ex = await nurse`SELECT id FROM nutrition_opd_records WHERE vn = ${vn} AND is_deleted IS NOT TRUE LIMIT 1`;
            record_id = ex.length ? Number(ex[0].id) : null;
        } catch (e) { if (!notReady(e)) throw e; }

        const weight = pos(r.bw), height = pos(r.height);
        return {
            success: true,
            data: {
                vn, hn, visit_date: vstdate, vsttime: r.vsttime ? String(r.vsttime).slice(0, 5) : null,
                patient_name: String(r.name ?? '').trim(),
                sex: r.sex === '1' ? 'ชาย' : r.sex === '2' ? 'หญิง' : null,
                age_y: ageAt(r.birthday, vstdate),
                weight_kg: weight === null ? null : Math.round(weight * 10) / 10,
                height_cm: height,
                bmi: pos(r.bmi) === null ? null : Math.round(Number(r.bmi) * 10) / 10,
                bp_s: pos(r.bps), bp_d: pos(r.bpd), pulse: pos(r.pulse),
                clinic: r.clinic ? String(r.clinic) : null,
                /* เฉพาะรหัสโรค ICD-10 (ขึ้นต้นด้วยตัวอักษร) ไม่เอารหัสหัตถการ ICD-9 ที่ปนอยู่ใน ovstdiag */
                dx: dx.filter(d => /^[A-Za-z]/.test(String(d.icd10 ?? ''))).map(d => ({ code: String(d.icd10).toUpperCase(), diagtype: d.diagtype ? String(d.diagtype) : null, name: d.name ? String(d.name) : null })),
                labs,
                lab_lookback_days: LAB_LOOKBACK_DAYS,
                underlying: UD_KEYS.filter(k => ud.has(k)),
                underlying_other: [...other].join(', ') || null,
                record_id,
            },
        };
    } catch (error) {
        return serverError(set, 'prefill', error);
    }
};

const COLS = nurse`
    id, visit_date, vn, hn, patient_name, sex, age_y,
    weight_kg::float8 AS weight_kg, height_cm::float8 AS height_cm, bmi::float8 AS bmi,
    underlying, underlying_other, dx, clinic, bp_s, bp_d, pulse, labs, counseling,
    staff_name, created_at, created_by, updated_at, updated_by`;
const present = (r: Row) => ({ ...r, visit_date: dateOnly(r.visit_date), created_at: fmtLocal(r.created_at), updated_at: fmtLocal(r.updated_at) });

export const listOpdRecords = async ({ query, set }: Context) => {
    const q = (query ?? {}) as Row;
    const from = String(q.from ?? ''), to = String(q.to ?? '');
    if (!ISO.test(from) || !ISO.test(to)) return fail(set, 400, 'รูปแบบวันที่ต้องเป็น YYYY-MM-DD');
    const span = (new Date(to).getTime() - new Date(from).getTime()) / 86_400_000;
    if (!(span >= 0)) return fail(set, 400, 'วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด');
    if (span > 366) return fail(set, 400, 'เลือกช่วงได้ไม่เกิน 366 วัน');
    try {
        const rows = await nurse`
            SELECT ${COLS} FROM nutrition_opd_records
            WHERE visit_date BETWEEN ${from} AND ${to} AND is_deleted IS NOT TRUE
            ORDER BY visit_date, id`;
        return { success: true, ready: true, data: rows.map(r => present(r as Row)) };
    } catch (error) {
        if (notReady(error)) return { ...NOT_READY, data: [] };
        return serverError(set, 'list', error);
    }
};

const LAB_KEYS = Object.keys(LAB_CODES);

/** ตรวจค่าจากฟอร์ม คืน string = ข้อความผิดพลาด (400) */
const buildValues = (p: Row): Row | string => {
    const visitDate = String(p.visit_date ?? '');
    if (!ISO.test(visitDate)) return 'วันที่มารับบริการไม่ถูกต้อง';
    const hn = normHn(p.hn);
    if (!hn) return 'กรุณาระบุ HN';
    const vn = text(p.vn, 20);
    if (!vn) return 'กรุณาเลือก visit';

    const checks: [string, number | null, number, number, string][] = [];
    const n = (k: string) => num(p[k]);
    const weight = n('weight_kg'), height = n('height_cm'), age = n('age_y');
    const bps = n('bp_s'), bpd = n('bp_d'), pulse = n('pulse');
    checks.push(['weight_kg', weight, 0.5, 400, 'น้ำหนัก'], ['height_cm', height, 30, 250, 'ส่วนสูง'], ['age_y', age, 0, 150, 'อายุ'],
        ['bp_s', bps, 30, 300, 'BP ตัวบน'], ['bp_d', bpd, 10, 200, 'BP ตัวล่าง'], ['pulse', pulse, 10, 300, 'ชีพจร']);
    for (const [, v, lo, hi, label] of checks) {
        if (Number.isNaN(v) || (v !== null && (v < lo || v > hi))) return `${label}ต้องอยู่ระหว่าง ${lo}–${hi}`;
    }
    const bmi = weight && height ? Math.round((weight / (height / 100) ** 2) * 10) / 10 : null;

    const underlying = Array.isArray(p.underlying)
        ? [...new Set(p.underlying.map(String))].filter(k => (UD_KEYS as readonly string[]).includes(k)) : [];

    const labsIn = (p.labs && typeof p.labs === 'object' ? p.labs : {}) as Record<string, Row>;
    const labs: Record<string, Row> = {};
    for (const k of LAB_KEYS) {
        const l = labsIn[k];
        const value = text(l?.value, 40);
        if (!value) continue;
        const d = String(l?.date ?? '');
        labs[k] = { value, date: ISO.test(d) ? d : null, item: text(l?.item, 100), unit: text(l?.unit, 30) };
    }

    return {
        visit_date: visitDate, vn, hn,
        patient_name: text(p.patient_name, 200), sex: text(p.sex, 10),
        age_y: age === null ? null : Math.round(age),
        weight_kg: weight, height_cm: height, bmi,
        underlying, underlying_other: underlying.includes('other') ? text(p.underlying_other, 500) : null,
        dx: text(p.dx, 4000), clinic: text(p.clinic, 200),
        bp_s: bps === null ? null : Math.round(bps), bp_d: bpd === null ? null : Math.round(bpd), pulse: pulse === null ? null : Math.round(pulse),
        labs,
        counseling: text(p.counseling, 8000),
    };
};

export const createOpdRecord = async ({ body, set, user }: Context & { user: unknown }) => {
    const v = buildValues((body ?? {}) as Row);
    if (typeof v === 'string') return fail(set, 400, v);
    const actor = await resolveActor(user);
    if (!actor) return fail(set, 403, 'ไม่พบข้อมูลบุคลากรของบัญชีนี้ จึงบันทึกไม่ได้');
    try {
        const now = new Date();
        const saved = await nurse`
            INSERT INTO nutrition_opd_records ${nurse({
                ...v, underlying: nurse.json(v.underlying as never), labs: nurse.json(v.labs as never),
                staff_id: actor.userId.slice(0, 50) || null, staff_name: actor.fullname.slice(0, 200),
                created_at: now, created_by: actor.username, updated_at: now, updated_by: actor.username,
            })}
            RETURNING ${COLS}`;
        return { success: true, message: 'บันทึกแล้ว', data: present(saved[0] as Row) };
    } catch (error) {
        if (String((error as { code?: string })?.code) === '23505') return fail(set, 409, 'visit นี้มีบันทึกอยู่แล้ว เปิดใบเดิมเพื่อแก้ไขแทน');
        return serverError(set, 'create', error);
    }
};

export const updateOpdRecord = async ({ params, body, set, user }: Context & { user: unknown }) => {
    const id = Number((params as { id?: string }).id);
    if (!Number.isInteger(id) || id <= 0) return fail(set, 400, 'id ไม่ถูกต้อง');
    const v = buildValues((body ?? {}) as Row);
    if (typeof v === 'string') return fail(set, 400, v);
    const actor = await resolveActor(user);
    if (!actor) return fail(set, 403, 'ไม่พบข้อมูลบุคลากรของบัญชีนี้ จึงบันทึกไม่ได้');
    try {
        const saved = await nurse`
            UPDATE nutrition_opd_records SET ${nurse({
                ...v, underlying: nurse.json(v.underlying as never), labs: nurse.json(v.labs as never),
                updated_at: new Date(), updated_by: actor.username,
            })}
            WHERE id = ${id} AND vn = ${v.vn as string} AND is_deleted IS NOT TRUE
            RETURNING ${COLS}`;
        if (!saved.length) return fail(set, 404, 'ไม่พบรายการที่ต้องการแก้ไข (อาจถูกลบไปแล้ว)');
        return { success: true, message: 'แก้ไขแล้ว', data: present(saved[0] as Row) };
    } catch (error) {
        return serverError(set, 'update', error);
    }
};

export const deleteOpdRecord = async ({ params, body, set, user }: Context & { user: unknown }) => {
    const id = Number((params as { id?: string }).id);
    if (!Number.isInteger(id) || id <= 0) return fail(set, 400, 'id ไม่ถูกต้อง');
    const reason = text((body as Row | undefined)?.reason, 500);
    if (!reason) return fail(set, 400, 'กรุณาระบุเหตุผลที่ลบ');
    const actor = await resolveActor(user);
    if (!actor) return fail(set, 403, 'ไม่พบข้อมูลบุคลากรของบัญชีนี้');
    try {
        const r = await nurse`
            UPDATE nutrition_opd_records
            SET is_deleted = TRUE, deleted_reason = ${reason}, updated_at = ${new Date()}, updated_by = ${actor.username}
            WHERE id = ${id} AND is_deleted IS NOT TRUE RETURNING id`;
        if (!r.length) return fail(set, 404, 'ไม่พบรายการที่ต้องการลบ');
        return { success: true, message: 'ลบแล้ว' };
    } catch (error) {
        return serverError(set, 'delete', error);
    }
};

/** ใบที่บันทึกแล้วของ visit (เปิดแก้ไขจากหน้าค้นหา visit) */
export const getOpdRecordByVn = async ({ params, set }: Context) => {
    const vn = String((params as { vn?: string }).vn ?? '').trim();
    if (!vn || vn.length > 20) return fail(set, 400, 'กรุณาระบุ VN');
    try {
        const rows = await nurse`SELECT ${COLS} FROM nutrition_opd_records WHERE vn = ${vn} AND is_deleted IS NOT TRUE LIMIT 1`;
        if (!rows.length) return fail(set, 404, 'ยังไม่มีบันทึกของ visit นี้');
        return { success: true, data: present(rows[0] as Row) };
    } catch (error) {
        return serverError(set, 'by-vn', error);
    }
};
