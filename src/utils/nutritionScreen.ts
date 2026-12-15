import { nurse } from '../db';
import { fmtLocal } from './recordIntegrity';

/**
 * คัดกรองภาวะโภชนาการตอนรับเข้า — 1 แถวต่อ AN (sql/2026-12-15_admission_nutrition_screen.sql)
 * บังคับตอบครั้งแรกที่รับเป็นผู้ป่วยใน · รับย้ายหอใน AN เดิมใช้คำตอบเดิม (แก้ได้)
 */

export const WEIGHT_METHODS = ['weighed', 'asked', 'estimated'] as const;
export type WeightMethod = typeof WEIGHT_METHODS[number];

export interface NutritionScreen {
    weight_loss_6m: boolean;
    intake_less_7d: boolean;
    critical_illness: boolean;
    weight_method: WeightMethod;
}
export interface NutritionScreenRow extends NutritionScreen {
    first_ward: string | null;
    created_by: string | null;
    created_at: string | null;
    updated_by: string | null;
    updated_at: string | null;
}

/** ตรวจว่ารัน sql แล้ว — ยังไม่รันก็ลงทะเบียนได้ตามเดิม ไม่บังคับตอบ */
let ready: Promise<boolean> | null = null;
export const screenTableReady = (): Promise<boolean> => {
    ready ??= nurse`SELECT to_regclass('admission_nutrition_screen') IS NOT NULL AS ok`
        .then(r => {
            const ok = !!r[0]?.ok;
            if (!ok) ready = null;
            return ok;
        })
        .catch(() => { ready = null; return false; });
    return ready;
};

/**
 * ค่าจากหน้าเว็บ: ไม่ส่งมาเลย = ไม่แตะ (undefined) · ส่งมาต้องครบทั้ง 4 ข้อ
 */
export const parseScreenInput = (v: unknown): { error: string } | NutritionScreen | undefined => {
    if (v === undefined || v === null) return undefined;
    const o = v as Record<string, unknown>;
    const yn = (x: unknown) => (typeof x === 'boolean' ? x : null);
    const a = yn(o.weight_loss_6m), b = yn(o.intake_less_7d), c = yn(o.critical_illness);
    const m = (WEIGHT_METHODS as readonly string[]).includes(String(o.weight_method)) ? o.weight_method as WeightMethod : null;
    if (a === null || b === null || c === null || m === null) return { error: 'กรุณาตอบแบบคัดกรองภาวะโภชนาการให้ครบ 4 ข้อ' };
    return { weight_loss_6m: a, intake_less_7d: b, critical_illness: c, weight_method: m };
};

type Sql = typeof nurse;

export const screenOf = async (an: string, sql: Sql = nurse): Promise<NutritionScreenRow | null> => {
    if (!(await screenTableReady())) return null;
    const rows = await sql`
        SELECT weight_loss_6m, intake_less_7d, critical_illness, weight_method, first_ward,
               created_by, created_at, updated_by, updated_at
        FROM admission_nutrition_screen WHERE an = ${an} LIMIT 1`;
    if (!rows.length) return null;
    const r = rows[0];
    return {
        weight_loss_6m: r.weight_loss_6m, intake_less_7d: r.intake_less_7d, critical_illness: r.critical_illness,
        weight_method: r.weight_method, first_ward: r.first_ward ?? null,
        created_by: r.created_by ?? null, created_at: fmtLocal(r.created_at),
        updated_by: r.updated_by ?? null, updated_at: fmtLocal(r.updated_at),
    };
};

/** บันทึก/แก้คำตอบของ AN — แถวแรกเก็บหอและแถวทะเบียนที่ตอบครั้งแรก */
export const upsertScreen = async (sql: Sql, an: string, s: NutritionScreen, by: string | null, firstId: number | null, firstWard: string | null) => {
    await sql`
        INSERT INTO admission_nutrition_screen
            (an, weight_loss_6m, intake_less_7d, critical_illness, weight_method, first_admission_list_id, first_ward, created_by, updated_by)
        VALUES (${an}, ${s.weight_loss_6m}, ${s.intake_less_7d}, ${s.critical_illness}, ${s.weight_method}, ${firstId}, ${firstWard}, ${by}, ${by})
        ON CONFLICT (an) DO UPDATE SET
            weight_loss_6m = EXCLUDED.weight_loss_6m,
            intake_less_7d = EXCLUDED.intake_less_7d,
            critical_illness = EXCLUDED.critical_illness,
            weight_method = EXCLUDED.weight_method,
            updated_by = EXCLUDED.updated_by,
            updated_at = now()`;
};
