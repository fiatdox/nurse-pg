import { nurse } from '../db';

/**
 * PEWS ตามฟอร์มปรอทเด็กของโรงพยาบาลพะเยา (4 ช่วงอายุ) — ใช้กับผู้ป่วยอายุต่ำกว่า 16 ปี (16 ปีขึ้นไปใช้ NEWS2)
 * ต้องตรงกับ app/lib/pews.ts ฝั่งหน้าจอ
 *
 * อายุนับเป็นปีเต็ม: 12 ปี 6 เดือน = ฟอร์ม 5–12 ปี · 13–15 ปี = ฟอร์ม "มากกว่า 12 ถึง 15 ปี"
 * ทารกอายุต่ำกว่า 1 เดือนไม่มีฟอร์มแยก ใช้ฟอร์ม 1 เดือน–1 ปี
 */
export type PewsBand = 'infant' | 'toddler' | 'school' | 'teen';

export const pewsBandOf = (years: number | null): PewsBand | null => {
    if (years === null || !Number.isFinite(years) || years < 0) return null;
    if (years < 1) return 'infant';
    if (years < 5) return 'toddler';
    if (years < 13) return 'school';
    if (years < 16) return 'teen';
    return null;
};

/** ตรวจว่ารัน sql/2026-12-09_vital_pews.sql แล้ว — ยังไม่รันก็บันทึกสัญญาณชีพได้ตามเดิม แค่ไม่มี PEWS/CRT */
let ready: Promise<boolean> | null = null;
export const pewsColumnsReady = (): Promise<boolean> => {
    ready ??= nurse`
        SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_name = 'nursing_vital_records'
          AND column_name IN ('crt_sec', 'pews_resp', 'pews_cvs', 'pews_behavior', 'pews_score', 'pews_band')`
        .then(r => {
            const ok = Number(r[0]?.n) === 6;
            /* ยังไม่รัน = ถามใหม่ครั้งหน้า รัน sql แล้วใช้ได้ทันทีไม่ต้อง restart */
            if (!ok) ready = null;
            return ok;
        })
        .catch(() => { ready = null; return false; });
    return ready;
};

/** RR สูงสุดที่รับได้ — ก่อนรัน sql ฐานข้อมูลยังจำกัด 60 */
export const RR_MAX_LEGACY = 60;
export const RR_MAX = 120;

/**
 * ตรวจและเติมคอลัมน์ PEWS/CRT ลงใน values (ใช้ทั้งบันทึกใหม่และแก้ไข)
 * - CRT เก็บได้ทุกวัย
 * - คะแนน PEWS เก็บเฉพาะเด็ก (มีช่วงอายุ) ผู้ใหญ่/ไม่รู้อายุ = NULL
 * - คะแนนรวมคิดเมื่อกรอกครบ 3 ด้าน
 * คืน string = ข้อความผิดพลาด (400)
 */
export const applyPews = async (
    payload: Record<string, unknown>, values: Record<string, unknown>, ageYears: number | null,
): Promise<string | null> => {
    const rr = values.vital_r as number | null;
    if (!(await pewsColumnsReady())) {
        if (rr !== null && rr > RR_MAX_LEGACY) return `อัตราการหายใจต้องเป็นจำนวนเต็ม 5–${RR_MAX_LEGACY}`;
        return null;
    }
    if (rr !== null && rr > RR_MAX) return `อัตราการหายใจต้องเป็นจำนวนเต็ม 5–${RR_MAX}`;

    const num = (k: string) => {
        const v = payload[k];
        return v === undefined || v === null || v === '' ? null : Number(v);
    };
    const crt = num('crt_sec');
    if (crt !== null && (!Number.isFinite(crt) || crt < 0 || crt > 10)) return 'CRT ต้องเป็นตัวเลข 0–10 วินาที';
    values.crt_sec = crt === null ? null : Math.round(crt * 10) / 10;

    const band = pewsBandOf(ageYears);
    const parts: Record<'pews_resp' | 'pews_cvs' | 'pews_behavior', number | null> = {
        pews_resp: num('pews_resp'), pews_cvs: num('pews_cvs'), pews_behavior: num('pews_behavior'),
    };
    const label = { pews_resp: 'Respi', pews_cvs: 'CVS', pews_behavior: 'Behavior' } as const;
    for (const [k, v] of Object.entries(parts) as [keyof typeof parts, number | null][]) {
        if (v !== null && (!Number.isInteger(v) || v < 0 || v > 3)) return `PEWS ${label[k]} ต้องเป็น 0–3`;
    }
    if (!band) {
        values.pews_resp = values.pews_cvs = values.pews_behavior = values.pews_score = values.pews_band = null;
        return null;
    }
    Object.assign(values, parts);
    const all = Object.values(parts);
    const any = all.some(v => v !== null);
    values.pews_score = all.every(v => v !== null) ? all.reduce((a, b) => a! + b!, 0) : null;
    values.pews_band = any ? band : null;
    return null;
};
