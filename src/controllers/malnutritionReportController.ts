import type { RowDataPacket } from 'mysql2/promise';
import { his, nurse } from '../db';

/**
 * รายงานการคัดกรองและประเมินภาวะโภชนาการของผู้ป่วยใน
 *
 * ผลประเมิน = รหัสวินิจฉัย ICD-10 E40–E46 (ภาวะขาดโปรตีนและพลังงาน) ใน iptdiag ของ HIS
 * ผลคัดกรอง = ช่อง "Nutrition" ในบันทึกรับผู้ป่วยของพยาบาล (nursing_admit_records) ถ้ามี
 *
 * หอผู้ป่วย = ipt.ward (หอที่จำหน่าย หรือหอที่นอนอยู่ตอนนี้) ไม่ใช่หอแรกรับ
 * อ่าน HIS อย่างเดียว ไม่เขียนอะไรกลับ
 */

/** ช่วงวันยาวได้ไม่เกินนี้ กันการสแกน ipt ทั้งตาราง */
const MAX_DAYS = 366;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

type Basis = 'dch' | 'reg';

interface DxRow extends RowDataPacket {
    an: string; hn: string; ptname: string | null; sex: string | null;
    age_y: number | null; age_m: number | null;
    ward: string | null; ward_name: string | null;
    regdate: string; dchdate: string | null; dchstts: string | null;
    los: number | null; pdx: string | null; dx: string | null;
}

const dateStr = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) {
        const p = (n: number) => String(n).padStart(2, '0');
        return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
    }
    return String(v).slice(0, 10);
};

export const getMalnutritionReport = async (
    { body, set }: { body: { date1: string; date2: string; basis?: Basis }; set: { status?: number | string } },
) => {
    const { date1, date2 } = body;
    const basis: Basis = body.basis === 'reg' ? 'reg' : 'dch';
    if (!ISO.test(date1) || !ISO.test(date2)) {
        set.status = 400;
        return { success: false, message: 'รูปแบบวันที่ต้องเป็น YYYY-MM-DD' };
    }
    const d1 = new Date(`${date1}T00:00:00`), d2 = new Date(`${date2}T00:00:00`);
    const span = (d2.getTime() - d1.getTime()) / 86_400_000;
    if (!Number.isFinite(span) || span < 0) {
        set.status = 400;
        return { success: false, message: 'วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด' };
    }
    if (span >= MAX_DAYS) {
        set.status = 400;
        return { success: false, message: `เลือกช่วงได้ไม่เกิน ${MAX_DAYS} วัน` };
    }

    try {
        /*
          เลือกผู้ป่วยในตามช่วงวันก่อน (มีดัชนีวันที่) แล้วค่อยหา dx E40–E46 รายคน
          รหัสใน HOSxP เก็บไม่มีจุด เช่น E43 / E440 / E441 — ช่วง >= 'E40' และ < 'E47' ครอบทั้งหมด
          รวม dx หลายรหัสไว้ในซับคิวรีก่อน เพื่อไม่ต้อง GROUP BY ทั้งแถว (ONLY_FULL_GROUP_BY)
        */
        const dateCol = basis === 'dch' ? 'i.dchdate' : 'i.regdate';
        const sql = `
            SELECT i.an, i.hn,
                   CONCAT(COALESCE(p.pname, ''), COALESCE(p.fname, ''), ' ', COALESCE(p.lname, '')) AS ptname,
                   p.sex, s.age_y, s.age_m,
                   i.ward, w.name AS ward_name,
                   i.regdate, i.dchdate, i.dchstts,
                   DATEDIFF(COALESCE(i.dchdate, CURDATE()), i.regdate) AS los,
                   s.pdx, x.dx
            FROM ipt i
            JOIN (
                SELECT d.an, GROUP_CONCAT(DISTINCT CONCAT(UPPER(d.icd10), ':', COALESCE(d.diagtype, ''))
                                          ORDER BY d.diagtype, d.icd10 SEPARATOR ',') AS dx
                FROM iptdiag d
                JOIN ipt i2 ON i2.an = d.an
                WHERE ${dateCol.replace('i.', 'i2.')} BETWEEN ? AND ?
                  AND d.icd10 >= 'E40' AND d.icd10 < 'E47'
                GROUP BY d.an
            ) x ON x.an = i.an
            LEFT JOIN an_stat s ON s.an = i.an
            LEFT JOIN patient p ON p.hn = i.hn
            LEFT JOIN ward w    ON w.ward = i.ward
            ORDER BY w.name, ${dateCol}, i.an`;
        const [rows] = await his.execute<DxRow[]>(sql, [date1, date2]);

        /* ชื่อรหัสโรค (ICD-10) จาก HIS */
        const codes = [...new Set(rows.flatMap(r => (r.dx ?? '').split(',').map(t => t.split(':')[0]).filter(Boolean)))];
        const names: Record<string, string> = {};
        if (codes.length) {
            const [nr] = await his.query<RowDataPacket[]>(
                `SELECT UPPER(code) AS code, name FROM icd101 WHERE code IN (?)`, [codes]);
            for (const r of nr) names[String(r.code)] = String(r.name ?? '');
        }

        /* ผลคัดกรองแรกรับของพยาบาล (บันทึกล่าสุดต่อ AN) */
        const ans = rows.map(r => String(r.an));
        const screen = new Map<string, { nutrition_screening: string | null; weight: number | null; height: number | null; bmi: number | null }>();
        if (ans.length) {
            const sr = await nurse`
                SELECT DISTINCT ON (an) an, nutrition_screening,
                       weight::float8 AS weight, height::float8 AS height, bmi::float8 AS bmi
                FROM nursing_admit_records
                WHERE an IN ${nurse(ans)} AND is_deleted IS NOT TRUE
                ORDER BY an, record_datetime DESC NULLS LAST, id DESC`;
            for (const r of sr) {
                screen.set(String(r.an), {
                    nutrition_screening: r.nutrition_screening ?? null,
                    weight: r.weight ?? null, height: r.height ?? null, bmi: r.bmi ?? null,
                });
            }
        }

        const data = rows.map(r => {
            const dx = (r.dx ?? '').split(',').filter(Boolean).map(t => {
                const [code, diagtype] = t.split(':');
                return { code, diagtype: diagtype || null, name: names[code] ?? null };
            });
            const sc = screen.get(String(r.an));
            return {
                an: String(r.an), hn: String(r.hn), ptname: (r.ptname ?? '').trim(),
                sex: r.sex ?? null,
                age_y: r.age_y === null ? null : Number(r.age_y),
                age_m: r.age_m === null ? null : Number(r.age_m),
                ward: r.ward ?? null, ward_name: r.ward_name ?? (r.ward ? `หอ ${r.ward}` : 'ไม่ระบุหอ'),
                regdate: dateStr(r.regdate), dchdate: dateStr(r.dchdate), dchstts: r.dchstts ?? null,
                los: r.los === null ? null : Number(r.los),
                pdx: r.pdx ? String(r.pdx).toUpperCase() : null,
                dx,
                screening: sc?.nutrition_screening ?? null,
                screened: !!sc,
                weight: sc?.weight ?? null, height: sc?.height ?? null, bmi: sc?.bmi ?? null,
            };
        });

        return { success: true, basis, date1, date2, data };
    } catch (error) {
        console.error('Malnutrition report failed:', error);
        set.status = 500;
        return { success: false, message: 'ดึงข้อมูลจาก HIS ไม่สำเร็จ' };
    }
};
