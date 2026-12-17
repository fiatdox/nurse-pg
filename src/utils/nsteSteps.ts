/**
 * NSTE-CARE: นิยามแบบบันทึก F1–F12 และตัวตรวจข้อมูล
 *
 * ทุกขั้นมี 5 องค์ประกอบร่วม (เก็บเป็นคอลัมน์ของ nste_steps): เวลาเริ่ม/เสร็จ สถานะ ผู้รับผิดชอบ รหัสล่าช้า
 * ส่วนข้อมูลของแบบบันทึก (data jsonb) รับเฉพาะช่องที่นิยามไว้ ค่าตัวเลือกต้องอยู่ในรายการ — ช่องที่ไม่รู้จักถูกทิ้ง
 * หน้าจอมีสำเนาตัวเลือกไว้แสดงผล (app/special/nste-care/steps.ts) ถ้าแก้ต้องแก้ให้ตรงกัน
 */

export const STEP_CODES = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'] as const;
export type StepCode = typeof STEP_CODES[number];
export const isStepCode = (v: unknown): v is StepCode => typeof v === 'string' && (STEP_CODES as readonly string[]).includes(v);

export const STEP_STATUS = ['pending', 'in_progress', 'done', 'cancelled'] as const;
export type StepStatus = typeof STEP_STATUS[number];

export const DELAY_CODES: Record<string, string> = {
    D01: 'คิวหรือทรัพยากรเต็ม (Echo, Cath lab)',
    D02: 'รอแพทย์ตอบ Consult',
    D03: 'รอผล Lab',
    D04: 'ผู้ป่วยหรือญาติยังไม่ตัดสินใจ (Consent)',
    D05: 'ภาวะทางคลินิกยังไม่พร้อม',
    D06: 'ติดขั้นตอนสิทธิการรักษาหรือการ Refer',
    D07: 'นอกเวลาราชการ / วันหยุด',
    D08: 'ระบบหรือการสื่อสารขัดข้อง',
    D99: 'อื่น ๆ (ระบุ)',
};

/** ใครบันทึกขั้นไหนได้: nurse = พยาบาล (กลุ่มงานพยาบาล) + Case Manager + แอดมิน · cm = Case Manager + แอดมิน */
export const STEP_WRITER: Record<StepCode, 'nurse' | 'cm'> = {
    F1: 'nurse', F2: 'nurse', F3: 'nurse',
    F4: 'cm', F5: 'cm', F6: 'cm', F7: 'cm', F8: 'cm', F9: 'cm', F10: 'cm', F11: 'cm', F12: 'cm',
};

export type Field =
    | { t: 'enum'; values: string[] }
    | { t: 'multi'; values: string[] }
    | { t: 'int'; min: number; max: number }
    | { t: 'num'; min: number; max: number }
    | { t: 'datetime' }
    | { t: 'date' }
    | { t: 'time' }
    | { t: 'text'; max: number }
    | { t: 'bool' };

const NOT_GIVEN = ['contraindicated_bleeding', 'allergy', 'already_on', 'physician_decision', 'pending_dx', 'other'];

export const STEP_FIELDS: Record<StepCode, Record<string, Field>> = {
    F1: { note: { t: 'text', max: 500 } },
    F2: {
        onset_at: { t: 'datetime' },
        symptoms: { t: 'multi', values: ['typical_chest_pain', 'atypical_chest_pain', 'dyspnea', 'diaphoresis', 'syncope', 'epigastric', 'nausea', 'other'] },
        ecg_at: { t: 'datetime' },
        ecg_result: { t: 'enum', values: ['normal', 'st_depression', 't_inversion', 'st_elevation', 'new_lbbb', 'nonspecific', 'other'] },
        killip: { t: 'enum', values: ['I', 'II', 'III', 'IV'] },
        cardiac_arrest: { t: 'bool' },
        risk_factors: { t: 'multi', values: ['dm', 'ht', 'dlp', 'smoking', 'ckd', 'family_hx', 'prior_cad', 'prior_stroke'] },
        note: { t: 'text', max: 1000 },
    },
    F3: {
        dynamic: { t: 'enum', values: ['rising', 'falling', 'stable_high', 'normal', 'not_assessed'] },
        note: { t: 'text', max: 500 },
    },
    F4: {
        aspirin_not_given: { t: 'enum', values: NOT_GIVEN },
        p2y12_not_given: { t: 'enum', values: NOT_GIVEN },
        anticoag_not_given: { t: 'enum', values: NOT_GIVEN },
        note: { t: 'text', max: 500 },
    },
    F5: {
        risk_level: { t: 'enum', values: ['very_high', 'high', 'low'] },
        grace: { t: 'int', min: 0, max: 400 },
        heart: { t: 'int', min: 0, max: 10 },
        dx_at: { t: 'datetime' },
        cag_target: { t: 'enum', values: ['immediate_2h', 'early_24h', 'within_72h', 'selective', 'none'] },
        note: { t: 'text', max: 500 },
    },
    F6: {
        sent_at: { t: 'datetime' },
        channel: { t: 'enum', values: ['phone', 'line', 'his_consult', 'in_person', 'other'] },
        consultant: { t: 'text', max: 200 },
        replied_at: { t: 'datetime' },
        result: { t: 'enum', values: ['transfer_cag', 'standby_cag', 'medical_treatment', 'opd_follow', 'other'] },
        note: { t: 'text', max: 1000 },
    },
    F7: {
        requested_date: { t: 'date' },
        done_date: { t: 'date' },
        lvef: { t: 'int', min: 5, max: 90 },
        rwma: { t: 'enum', values: ['none', 'present', 'not_reported'] },
        note: { t: 'text', max: 500 },
    },
    F8: {
        plans: { t: 'multi', values: ['adjust_meds', 'standby_cag', 'admit', 'opd_follow', 'dse', 'refer', 'other'] },
        note: { t: 'text', max: 1000 },
    },
    F9: {
        appointment_date: { t: 'date' },
        done_at: { t: 'datetime' },
        hospital: { t: 'text', max: 200 },
        operator: { t: 'text', max: 200 },
        access: { t: 'enum', values: ['radial', 'femoral'] },
        vessels: { t: 'enum', values: ['0', '1', '2', '3', 'lm'] },
        intervention: { t: 'enum', values: ['none', 'pci', 'cabg', 'medical'] },
        complications: { t: 'multi', values: ['none', 'bleeding', 'hematoma', 'arrhythmia', 'aki', 'stroke', 'death', 'other'] },
        note: { t: 'text', max: 1000 },
    },
    F10: {
        disposition: { t: 'enum', values: ['admit', 'refer', 'discharge', 'death', 'against_advice'] },
        refer_reason: { t: 'enum', values: ['cag_pci', 'no_bed', 'specialist', 'patient_request', 'other'] },
        note: { t: 'text', max: 500 },
    },
    F11: {
        education: { t: 'multi', values: ['medication', 'diet', 'exercise', 'smoking_cessation', 'warning_signs', 'follow_up'] },
        follow_up: { t: 'multi', values: ['opd_cag', 'dse', 'opd_med', 'other'] },
        note: { t: 'text', max: 1000 },
    },
    F12: {
        attended: { t: 'enum', values: ['yes', 'no', 'not_due'] },
        extra_tests: { t: 'text', max: 500 },
        events: { t: 'multi', values: ['none', 'readmit', 'er_visit', 'mi', 'stroke', 'death', 'revasc'] },
        final_dx: { t: 'enum', values: ['nstemi', 'unstable_angina', 'stemi', 'non_cardiac', 'other_cardiac'] },
        final_icd10: { t: 'text', max: 10 },
        note: { t: 'text', max: 1000 },
    },
};

const DT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/;
const D = /^\d{4}-\d{2}-\d{2}$/;
const TM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** ตรวจข้อมูลของแบบบันทึก คืน object ที่สะอาด หรือ Error ข้อความภาษาไทย */
export const cleanStepData = (code: StepCode, raw: unknown): Record<string, unknown> | Error => cleanFields(STEP_FIELDS[code], raw);

/** ตรวจข้อมูลตามนิยามช่อง (ใช้ร่วมกับแบบบันทึกอื่นของ NSTE-CARE) — ช่องที่ไม่รู้จักถูกทิ้ง */
export const cleanFields = (spec: Record<string, Field>, raw: unknown): Record<string, unknown> | Error => {
    if (raw == null) return {};
    if (typeof raw !== 'object' || Array.isArray(raw)) return new Error('รูปแบบข้อมูลไม่ถูกต้อง');
    const out: Record<string, unknown> = {};
    for (const [k, f] of Object.entries(spec)) {
        const v = (raw as Record<string, unknown>)[k];
        if (v === undefined || v === null || v === '') continue;
        switch (f.t) {
            case 'enum':
                if (typeof v !== 'string' || !f.values.includes(v)) return new Error(`${k}: ค่าไม่อยู่ในตัวเลือก`);
                out[k] = v; break;
            case 'multi': {
                if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !f.values.includes(x))) return new Error(`${k}: ค่าไม่อยู่ในตัวเลือก`);
                const uniq = [...new Set(v as string[])];
                if (uniq.length) out[k] = uniq;
                break;
            }
            case 'int': case 'num': {
                const n = Number(v);
                if (!Number.isFinite(n) || n < f.min || n > f.max || (f.t === 'int' && !Number.isInteger(n))) return new Error(`${k}: ต้องอยู่ระหว่าง ${f.min}–${f.max}`);
                out[k] = n; break;
            }
            case 'datetime':
                if (typeof v !== 'string' || !DT.test(v) || Number.isNaN(Date.parse(v.replace(' ', 'T')))) return new Error(`${k}: รูปแบบวันเวลาไม่ถูกต้อง`);
                out[k] = v.replace('T', ' ').slice(0, 16); break;
            case 'date':
                if (typeof v !== 'string' || !D.test(v) || Number.isNaN(Date.parse(v))) return new Error(`${k}: รูปแบบวันที่ไม่ถูกต้อง`);
                out[k] = v; break;
            case 'time':
                if (typeof v !== 'string' || !TM.test(v)) return new Error(`${k}: รูปแบบเวลาไม่ถูกต้อง (HH:mm)`);
                out[k] = v; break;
            case 'text': {
                const s = String(v).trim().slice(0, f.max);
                if (s) out[k] = s;
                break;
            }
            case 'bool':
                if (typeof v !== 'boolean') return new Error(`${k}: ต้องเป็นจริง/เท็จ`);
                out[k] = v; break;
        }
    }
    return out;
};
