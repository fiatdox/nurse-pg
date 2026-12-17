/**
 * NSTE-CARE: แบบบันทึกข้อมูลการให้คำปรึกษา-ผลการทำหัตถการผู้ป่วยกลุ่มโรคหัวใจและหลอดเลือด (1 เคส = 1 ฉบับ)
 *
 * ตามแบบฟอร์มกระดาษ (ฉบับแก้ไข 16 ธ.ค. 2569) 8 หัวข้อ:
 *   1 หัตถการ-ให้คำแนะนำ-ประเมิน   2 วันที่และการตัดสินใจ   3 การส่งตรวจ / การ Refer
 *   4 ผล CAG ภาพรวม   5 ผลการสวนหัวใจรายเส้น   6 PCI / POBA   7 แผนการรักษาเพิ่มเติม   8 บันทึกของแพทย์/Case Manager
 * ข้อมูลส่วนหัว (ชื่อ HN AN หอ อายุ เพศ) อ่านจากเคสและ HIS ไม่เก็บซ้ำ
 * หน้าจอมีสำเนาตัวเลือก (app/special/nste-care/consult.ts) ถ้าแก้ต้องแก้ให้ตรงกัน
 */
import { cleanFields, type Field } from './nsteSteps';

export const VESSELS = ['lm', 'lad', 'lcx', 'rca'] as const;
const SEGMENTS = ['proximal', 'mid', 'distal'];
/** แถวของหัวข้อ 3: วันที่ + เวลา + หมายเหตุ (วันนัด OPD ไม่มีเวลา) */
export const REFER_ROWS = ['standby', 'queue', 'refer', 'dse', 'notify'] as const;

const pct: Field = { t: 'int', min: 0, max: 100 };

export const CONSULT_FIELDS: Record<string, Field> = {
    // 1
    procedures: {
        t: 'multi',
        values: ['cag_pci', 'dse', 'tte', 'rfa', 'cabg', 'ppm_aicd_crt', 'rhc', 'device_closure', 'holter', 'est', 'valve_surgery', 'hf_6mwt_qol', 'other'],
    },
    procedure_other: { t: 'text', max: 200 },
    // 2
    admit_date: { t: 'date' },
    consult_date: { t: 'date' },
    advice_date: { t: 'date' },
    echo_date: { t: 'date' },
    decision: { t: 'enum', values: ['consent', 'refuse', 'pending'] },
    decision_change_date: { t: 'date' },
    decision_note: { t: 'text', max: 500 },
    // 3
    ...Object.fromEntries(REFER_ROWS.flatMap(r => [
        [`${r}_date`, { t: 'date' } as Field],
        [`${r}_time`, { t: 'time' } as Field],
        [`${r}_note`, { t: 'text', max: 300 } as Field],
    ])),
    opd_date: { t: 'date' },
    opd_note: { t: 'text', max: 300 },
    // 4
    cag_overview: { t: 'multi', values: ['1vv', '2vv', '3vv', 'lm'] },
    // 5
    ...Object.fromEntries(VESSELS.flatMap(v => [
        [`${v}_result`, { t: 'enum', values: ['normal', 'mild', 'stenosis'] } as Field],
        [`${v}_proximal`, pct],
        [`${v}_mid`, pct],
        [`${v}_distal`, pct],
    ])),
    // 6
    ...Object.fromEntries(VESSELS.flatMap(v => [
        [`pci_${v}`, { t: 'multi', values: SEGMENTS } as Field],
        [`poba_${v}`, { t: 'multi', values: SEGMENTS } as Field],
    ])),
    // 7
    plan_medical: { t: 'bool' },
    plan_medical_vessels: { t: 'multi', values: [...VESSELS] },
    plan_cabg: { t: 'bool' },
    // 8
    note: { t: 'text', max: 3000 },
    counselor: { t: 'text', max: 200 },
    record_date: { t: 'date' },
};

/** ตีบมีนัยสำคัญ: Left main ≥ 50% · เส้นอื่น ≥ 70% (เกณฑ์ทั่วไปของการพิจารณา revascularization) */
export const SIGNIFICANT_PCT: Record<(typeof VESSELS)[number], number> = { lm: 50, lad: 70, lcx: 70, rca: 70 };

/** สรุปแบบบันทึกสำหรับ Dashboard — ไม่มีข้อความอิสระ (หมายเหตุ/ชื่อ) */
export const consultSummary = (data: Record<string, unknown> | null | undefined) => {
    if (!data) return null;
    const arr = (k: string) => (Array.isArray(data[k]) ? (data[k] as string[]) : []);
    const str = (k: string) => (typeof data[k] === 'string' && data[k] ? String(data[k]) : null);
    let maxStenosis: number | null = null;
    const significant: string[] = [];
    for (const v of VESSELS) {
        if (data[`${v}_result`] !== 'stenosis') continue;
        const top = Math.max(...SEGMENTS.map(s => Number(data[`${v}_${s}`] ?? -1)));
        if (top < 0) continue;
        maxStenosis = Math.max(maxStenosis ?? 0, top);
        if (top >= SIGNIFICANT_PCT[v]) significant.push(v);
    }
    const revasc = VESSELS.filter(v => arr(`pci_${v}`).length || arr(`poba_${v}`).length);
    return {
        decision: str('decision'), decision_changed: !!str('decision_change_date'),
        procedures: arr('procedures'), cag_overview: arr('cag_overview'),
        cag_reported: VESSELS.some(v => !!data[`${v}_result`]),
        max_stenosis: maxStenosis, significant, revasc,
        plan_medical: data.plan_medical === true, plan_cabg: data.plan_cabg === true,
        consult_date: str('consult_date'), advice_date: str('advice_date'),
        refer_date: str('refer_date'), opd_date: str('opd_date'), record_date: str('record_date'),
    };
};
export type ConsultSummary = NonNullable<ReturnType<typeof consultSummary>>;

/** ตรวจข้อมูลแบบบันทึก + กฎข้ามช่อง */
export const cleanConsult = (raw: unknown): Record<string, unknown> | Error => {
    const d = cleanFields(CONSULT_FIELDS, raw);
    if (d instanceof Error) return d;
    const procs = (d.procedures as string[] | undefined) ?? [];
    if (!procs.includes('other')) delete d.procedure_other;
    else if (!d.procedure_other) return new Error('เลือก "อื่น ๆ" ต้องระบุหัตถการ');
    // ผลไม่ใช่ "ตีบ" ไม่มี % ความตีบ
    for (const v of VESSELS) {
        if (d[`${v}_result`] !== 'stenosis') for (const s of SEGMENTS) delete d[`${v}_${s}`];
        else if (SEGMENTS.every(s => d[`${v}_${s}`] === undefined)) return new Error(`${v.toUpperCase()}: เลือก "ตีบ" ต้องระบุ % อย่างน้อย 1 ตำแหน่ง`);
    }
    if (d.plan_medical !== true) delete d.plan_medical_vessels;
    // เวลาไม่มีวันที่ = ไม่มีความหมาย
    for (const r of REFER_ROWS) if (!d[`${r}_date`]) delete d[`${r}_time`];
    return d;
};
