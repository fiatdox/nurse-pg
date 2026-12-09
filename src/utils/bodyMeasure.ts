import type { RowDataPacket } from 'mysql2/promise';
import { his, nurse } from '../db';
import { fmtLocal } from './recordIntegrity';

/**
 * น้ำหนัก/ส่วนสูงของผู้ป่วยใน 1 admit (AN) จากสองแหล่ง
 * - register: ที่พยาบาลลงตอนรับเข้า (admission_list) — แถวล่าสุดที่มีค่า (รับย้ายหลายหอได้หลายแถว)
 * - his:      ซักประวัติใน HIS (opdscreen ของ visit ที่ผูกกับ AN) — ค่าล่าสุดที่ไม่ว่างแยกแต่ละค่า
 * งานโภชนาการ (NAF, SPENT) ใช้ register ก่อน ไม่มีค่อยใช้ his
 */

export const BODY_SOURCES = ['measured', 'his', 'carried', 'reported'] as const;

/** ตรวจว่ารัน sql/2026-12-09_admission_body_measure.sql แล้ว — ยังไม่รันก็ลงทะเบียนได้ตามเดิม */
let ready: Promise<boolean> | null = null;
export const bodyColumnsReady = (): Promise<boolean> => {
    ready ??= nurse`
        SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_name = 'admission_list' AND column_name IN ('weight_kg', 'height_cm', 'body_measure_source')`
        .then(r => {
            const ok = Number(r[0]?.n) === 3;
            if (!ok) ready = null;
            return ok;
        })
        .catch(() => { ready = null; return false; });
    return ready;
};

/**
 * ตรวจค่าที่ส่งมาจากหน้าลงทะเบียน/แก้ไขการรับเข้า (ไม่บังคับกรอก)
 * คืน error เป็นข้อความไทยเมื่อค่าอยู่นอกช่วงเดียวกับ CHECK ในฐานข้อมูล
 */
export const parseBodyInput = (weight: unknown, height: unknown, source: unknown):
    { error: string } | { w: number | null; h: number | null; src: string | null } => {
    const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
    const w = num(weight), h = num(height);
    if (w !== null && !(w >= 0.3 && w <= 400)) return { error: 'น้ำหนักต้องอยู่ระหว่าง 0.3–400 กก.' };
    if (h !== null && !(h >= 20 && h <= 250)) return { error: 'ส่วนสูงต้องอยู่ระหว่าง 20–250 ซม.' };
    const has = w !== null || h !== null;
    const src = !has ? null : (BODY_SOURCES as readonly string[]).includes(String(source)) ? String(source) : 'measured';
    return { w: w === null ? null : Math.round(w * 10) / 10, h: h === null ? null : Math.round(h * 10) / 10, src };
};

export interface BodyValue { weight_kg: number | null; height_cm: number | null; bmi: number | null }
export interface RegisterBody extends BodyValue { source: string | null; ward: string | null; reg_datetime: string | null }
export interface HisBody extends BodyValue { vstdate: string | null }

const bmiOf = (w: number | null, h: number | null) => (w && h ? Math.round((w / (h / 100) ** 2) * 10) / 10 : null);
const pos = (v: unknown) => (v !== null && v !== undefined && Number(v) > 0 ? Number(v) : null);

export const registerBodyOf = async (an: string): Promise<RegisterBody | null> => {
    if (!(await bodyColumnsReady())) return null;
    const rows = await nurse`
        SELECT weight_kg::float8 AS weight_kg, height_cm::float8 AS height_cm, body_measure_source, ward, reg_datetime
        FROM admission_list
        WHERE an = ${an} AND (weight_kg IS NOT NULL OR height_cm IS NOT NULL)
        ORDER BY reg_datetime DESC NULLS LAST, admission_list_id DESC
        LIMIT 1`;
    if (!rows.length) return null;
    const r = rows[0];
    const w = pos(r.weight_kg), h = pos(r.height_cm);
    return { weight_kg: w, height_cm: h, bmi: bmiOf(w, h), source: r.body_measure_source ?? null, ward: r.ward ?? null, reg_datetime: fmtLocal(r.reg_datetime) };
};

/** ค่าของแถวรับเข้าแถวเดียว (ใช้ตอนแก้ไขการรับเข้า) — แถวต้องเป็นของ AN นั้น */
export const rowBodyOf = async (id: number, an: string): Promise<(BodyValue & { source: string | null }) | null> => {
    if (!(await bodyColumnsReady())) return null;
    const rows = await nurse`
        SELECT weight_kg::float8 AS weight_kg, height_cm::float8 AS height_cm, body_measure_source
        FROM admission_list WHERE admission_list_id = ${id} AND an = ${an} LIMIT 1`;
    if (!rows.length) return null;
    const w = pos(rows[0].weight_kg), h = pos(rows[0].height_cm);
    return { weight_kg: w, height_cm: h, bmi: bmiOf(w, h), source: rows[0].body_measure_source ?? null };
};

export const hisBodyOf = async (an: string): Promise<HisBody> => {
    const [rows] = await his.execute<RowDataPacket[]>(
        `SELECT o.bw, o.height, o.bmi, ov.vstdate, o.vsttime
         FROM opdscreen o
         LEFT JOIN ovst ov ON o.vn = ov.vn
         WHERE ov.an = ?
         ORDER BY ov.vstdate DESC, o.vsttime DESC
         LIMIT 20`, [an]);
    const pick = (k: 'bw' | 'height' | 'bmi') => {
        const r = rows.find(x => pos(x[k]) !== null);
        return r ? { value: pos(r[k])!, date: fmtLocal(r.vstdate)?.slice(0, 10) ?? null } : null;
    };
    const bw = pick('bw'), height = pick('height'), bmi = pick('bmi');
    return {
        weight_kg: bw ? Math.round(bw.value * 10) / 10 : null,
        height_cm: height?.value ?? null,
        bmi: bmi ? Math.round(bmi.value * 10) / 10 : null,
        vstdate: bw?.date ?? height?.date ?? null,
    };
};
