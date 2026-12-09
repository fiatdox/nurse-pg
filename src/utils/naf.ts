/**
 * NUTRITION ALERT FORM (NAF) แบบประเมินภาวะโภชนาการ SD-IM-003.080
 * Ref: Komindr S, et al. Simplified malnutrition tool for Thai patients. Asia Pac J Clin Nutr 2013;22(4):516-521
 *
 * ไฟล์นี้มีสองสำเนาที่ต้องเหมือนกันทุกตัวอักษร:
 *   backend  src/utils/naf.ts   — คิดคะแนนจริงตอนบันทึก (ไม่เชื่อคะแนนที่หน้าจอส่งมา)
 *   frontend app/lib/naf.ts     — แสดงคะแนนรวมสดขณะกรอก
 * ไม่ import อะไรเลย เพื่อให้คัดลอกข้ามกันได้ตรง ๆ
 *
 * การคิดคะแนน (ตามฟอร์มหน้า 1)
 * - ข้อ 1 ส่วนสูง: ไม่มีคะแนน ใช้คิด BMI
 * - ข้อ 2 ทราบน้ำหนัก: 2.1 วิธีชั่ง + 2.2 BMI · ไม่ทราบน้ำหนัก (ชั่งไม่ได้): ใช้ Albumin ถ้าไม่มีใช้ TLC อย่างใดอย่างหนึ่ง
 * - ข้อ 3, 4, 5.1, 5.2, 7: เลือก 1 ช่อง
 * - ข้อ 6 (6.1/6.2/6.3) และข้อ 8: เลือกได้มากกว่า 1 ช่อง คะแนนรวมทุกช่องที่เลือก
 * - รวม 0–5 = A · 6–10 = B · ≥ 11 = C
 */

export type NafLevel = 'A' | 'B' | 'C';
export interface NafOption { value: string; label: string; score: number }

export const NAF_MAX_ROUNDS = 3;

export const INFO_SOURCES: { value: string; label: string }[] = [
    { value: 'patient', label: 'ผู้ป่วย' },
    { value: 'relative', label: 'ญาติ' },
    { value: 'other', label: 'อื่นๆ' },
];

export const HEIGHT_METHODS: { value: string; label: string }[] = [
    { value: 'height', label: 'วัดส่วนสูง' },
    { value: 'length', label: 'วัดความยาวตัว' },
    { value: 'arm_span', label: 'Arm span' },
    { value: 'reported', label: 'ญาติบอก' },
];

/** ข้อที่เลือกได้ช่องเดียว */
export const NAF_SINGLE: Record<'weight_method' | 'shape' | 'weight_change' | 'food_type' | 'food_amount' | 'access', { title: string; options: NafOption[] }> = {
    weight_method: {
        title: '2.1 น้ำหนัก',
        options: [
            { value: 'lying', label: 'ชั่งในท่านอน', score: 1 },
            { value: 'standing', label: 'ชั่งในท่ายืน', score: 0 },
            { value: 'unable', label: 'ชั่งไม่ได้', score: 0 },
            { value: 'reported', label: 'ญาติบอก', score: 0 },
        ],
    },
    shape: {
        title: '3. รูปร่างของผู้ป่วย',
        options: [
            { value: 'very_thin', label: 'ผอมมาก', score: 2 },
            { value: 'thin', label: 'ผอม', score: 1 },
            { value: 'very_obese', label: 'อ้วนมาก', score: 1 },
            { value: 'normal', label: 'ปกติ-อ้วนปานกลาง', score: 0 },
        ],
    },
    weight_change: {
        title: '4. น้ำหนักเปลี่ยนใน 4 สัปดาห์',
        options: [
            { value: 'decreased', label: 'ลดลง/ผอมลง', score: 2 },
            { value: 'increased', label: 'เพิ่มขึ้น/อ้วนขึ้น', score: 1 },
            { value: 'unknown', label: 'ไม่ทราบ', score: 0 },
            { value: 'same', label: 'คงเดิม', score: 0 },
        ],
    },
    food_type: {
        title: '5.1 ลักษณะอาหาร',
        options: [
            { value: 'liquid', label: 'อาหารน้ำๆ', score: 2 },
            { value: 'full_liquid', label: 'อาหารเหลวๆ', score: 2 },
            { value: 'soft', label: 'อาหารนุ่มกว่าปกติ', score: 1 },
            { value: 'regular', label: 'อาหารเหมือนปกติ', score: 0 },
        ],
    },
    food_amount: {
        title: '5.2 ปริมาณที่กิน',
        options: [
            { value: 'very_little', label: 'กินน้อยมาก', score: 2 },
            { value: 'less', label: 'กินน้อยลง', score: 1 },
            { value: 'more', label: 'กินมากขึ้น', score: 0 },
            { value: 'same', label: 'กินเท่าปกติ', score: 0 },
        ],
    },
    access: {
        title: '7. ความสามารถในการเข้าถึงอาหาร',
        options: [
            { value: 'bedridden', label: 'นอนติดเตียง', score: 2 },
            { value: 'some_help', label: 'ต้องมีผู้ช่วยบ้าง', score: 1 },
            { value: 'sit_lie', label: 'นั่งๆ นอนๆ', score: 0 },
            { value: 'normal', label: 'ปกติ', score: 0 },
        ],
    },
};

/** ข้อ 6 อาการต่อเนื่อง > 2 สัปดาห์ (เลือกได้มากกว่า 1 ช่อง · "ปกติ" เลือกคู่กับช่องอื่นในแถวเดียวกันไม่ได้) */
export const NAF_MULTI: Record<'swallow' | 'gi' | 'eating', { title: string; options: NafOption[] }> = {
    swallow: {
        title: '6.1 ปัญหาทางการเคี้ยว/กลืนอาหาร',
        options: [
            { value: 'choking', label: 'สำลัก', score: 2 },
            { value: 'difficulty', label: 'เคี้ยว/กลืนลำบาก/ได้อาหารทางสายยาง', score: 2 },
            { value: 'normal', label: 'กลืนได้ปกติ', score: 0 },
        ],
    },
    gi: {
        title: '6.2 ปัญหาระบบทางเดินอาหาร',
        options: [
            { value: 'diarrhea', label: 'ท้องเสีย', score: 2 },
            { value: 'abdominal_pain', label: 'ปวดท้อง', score: 2 },
            { value: 'normal', label: 'ปกติ', score: 0 },
        ],
    },
    eating: {
        title: '6.3 ปัญหาระหว่างกินอาหาร',
        options: [
            { value: 'vomiting', label: 'อาเจียน', score: 2 },
            { value: 'nausea', label: 'คลื่นไส้', score: 2 },
            { value: 'normal', label: 'ปกติ', score: 0 },
        ],
    },
};

/** ข้อ 8 โรคที่เป็นอยู่ (เลือกได้มากกว่า 1 ช่อง) · other_3 / other_6 ต้องระบุชื่อโรค */
export const NAF_DISEASES: (NafOption & { group: 3 | 6 })[] = [
    { value: 'dm', label: 'DM (เบาหวาน)', score: 3, group: 3 },
    { value: 'ckd_esrd', label: 'CKD-ESRD (ไตเรื้อรัง)', score: 3, group: 3 },
    { value: 'septicemia', label: 'Septicemia (ติดเชื้อในกระแสเลือด)', score: 3, group: 3 },
    { value: 'solid_cancer', label: 'Solid cancer (มะเร็งทั่วไป)', score: 3, group: 3 },
    { value: 'chf', label: 'Chronic heart failure (หัวใจล้มเหลวเรื้อรัง)', score: 3, group: 3 },
    { value: 'hip_fracture', label: 'Hip fracture (ข้อสะโพกหัก)', score: 3, group: 3 },
    { value: 'copd', label: 'COPD (ปอดอุดกั้นเรื้อรัง)', score: 3, group: 3 },
    { value: 'head_injury', label: 'Severe head injury (บาดเจ็บที่ศีรษะรุนแรง)', score: 3, group: 3 },
    { value: 'burn', label: '≥ 2° of burn (แผลไฟไหม้ระดับ 2 ขึ้นไป)', score: 3, group: 3 },
    { value: 'cirrhosis', label: 'CLD/Cirrhosis/Hepatic encephalopathy (ตับเรื้อรัง)', score: 3, group: 3 },
    { value: 'other_3', label: 'อื่นๆ (ความรุนแรงน้อยถึงปานกลาง)', score: 3, group: 3 },
    { value: 'severe_pneumonia', label: 'Severe pneumonia (ปอดบวมขั้นรุนแรง)', score: 6, group: 6 },
    { value: 'critically_ill', label: 'Critically ill (ผู้ป่วยวิกฤติ)', score: 6, group: 6 },
    { value: 'multiple_fracture', label: 'Multiple fracture (กระดูกหักหลายตำแหน่ง)', score: 6, group: 6 },
    { value: 'stroke', label: 'Stroke/CVA (อัมพาต)', score: 6, group: 6 },
    { value: 'hematologic_malignancy', label: 'Malignant hematologic disease/Bone marrow transplant (มะเร็งเม็ดเลือด/ปลูกถ่ายไขกระดูก)', score: 6, group: 6 },
    { value: 'other_6', label: 'อื่นๆ (ความรุนแรงมาก)', score: 6, group: 6 },
];

export const NAF_LEVEL: Record<NafLevel, { range: string; title: string; action: string; color: string }> = {
    A: { range: '0–5', title: 'Normal–Mild malnutrition', color: 'green', action: 'ไม่พบความเสี่ยงต่อการเกิดภาวะทุพโภชนาการ พยาบาลจะทำการประเมินภาวะโภชนาการซ้ำภายใน 7 วัน' },
    B: { range: '6–10', title: 'Moderate malnutrition', color: 'orange', action: 'แจ้งให้แพทย์และนักกำหนดอาหาร/นักโภชนาการทราบผลทันที ให้นักกำหนดอาหาร/นักโภชนาการทำการประเมินภาวะโภชนาการ และให้แพทย์ทำการดูแลรักษาภายใน 3 วัน' },
    C: { range: '≥ 11', title: 'Severe malnutrition', color: 'red', action: 'แจ้งให้แพทย์และนักกำหนดอาหาร/นักโภชนาการทราบผลทันที ให้นักกำหนดอาหาร/นักโภชนาการทำการประเมินภาวะโภชนาการ และให้แพทย์ทำการดูแลรักษาภายใน 24 ชั่วโมง' },
};

/** ประเมินซ้ำ/ส่งต่อภายใน (ชั่วโมง) นับจากเวลาประเมิน */
export const NAF_DUE_HOURS: Record<NafLevel, number> = { A: 7 * 24, B: 3 * 24, C: 24 };

export const nafLevelOf = (total: number): NafLevel => (total >= 11 ? 'C' : total >= 6 ? 'B' : 'A');

export interface NafInput {
    height_cm?: number | null;
    weight_kg?: number | null;
    albumin_gdl?: number | null;
    tlc?: number | null;
    weight_method?: string | null;
    shape?: string | null;
    weight_change?: string | null;
    food_type?: string | null;
    food_amount?: string | null;
    swallow?: string[] | null;
    gi?: string[] | null;
    eating?: string[] | null;
    access?: string | null;
    diseases?: string[] | null;
    disease_other_3?: string | null;
    disease_other_6?: string | null;
}

export interface NafResult {
    items: Record<string, number | null>;
    bmi: number | null;
    total: number;
    level: NafLevel;
    /** ข้อที่ยังตอบไม่ครบ/ไม่ถูกต้อง (ว่าง = บันทึกได้) */
    errors: string[];
    /** ข้อความเตือนที่ไม่บล็อกการบันทึก */
    warnings: string[];
}

const num = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

export const bmiOf = (weightKg: number | null, heightCm: number | null): number | null =>
    weightKg && heightCm ? Math.round((weightKg / ((heightCm / 100) ** 2)) * 10) / 10 : null;

/** BMI < 17.0 = 2 · 17.0–18.0 = 1 · 18.1–29.9 = 0 · ≥ 30.0 = 1 (ใช้ BMI ทศนิยม 1 ตำแหน่ง) */
export const bmiScore = (bmi: number) => (bmi < 17 ? 2 : bmi <= 18 ? 1 : bmi < 30 ? 0 : 1);
/** Albumin ≤ 2.5 = 3 · 2.6–2.9 = 2 · 3.0–3.5 = 1 · > 3.5 = 0 (g/dl) */
export const albuminScore = (a: number) => (a <= 2.5 ? 3 : a < 3 ? 2 : a <= 3.5 ? 1 : 0);
/** TLC ≤ 1,000 = 3 · 1,001–1,200 = 2 · 1,201–1,500 = 1 · > 1,500 = 0 (cells/mm³) */
export const tlcScore = (t: number) => (t <= 1000 ? 3 : t <= 1200 ? 2 : t <= 1500 ? 1 : 0);

export const computeNaf = (x: NafInput): NafResult => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const items: Record<string, number | null> = {};

    /* ข้อ 2: ทราบน้ำหนัก → วิธีชั่ง + BMI · ชั่งไม่ได้ → Albumin หรือ TLC */
    const height = num(x.height_cm), weight = num(x.weight_kg);
    const albumin = num(x.albumin_gdl), tlc = num(x.tlc);
    const wm = NAF_SINGLE.weight_method.options.find(o => o.value === x.weight_method);
    let bmi: number | null = null;
    items.weight_method = null; items.bmi = null; items.albumin = null; items.tlc = null;
    if (!wm) {
        errors.push('ข้อ 2.1 น้ำหนัก: เลือกวิธีชั่ง');
    } else if (wm.value === 'unable') {
        items.weight_method = 0;
        if (albumin !== null) items.albumin = albuminScore(albumin);
        else if (tlc !== null) items.tlc = tlcScore(tlc);
        else warnings.push('ชั่งน้ำหนักไม่ได้และไม่มีผล Albumin/TLC — ข้อ 2 ได้ 0 คะแนน');
    } else {
        items.weight_method = wm.score;
        if (height === null) errors.push('ข้อ 1 ส่วนสูง: กรอกส่วนสูง/ความยาวตัว (ซม.) เพื่อคิด BMI');
        if (weight === null) errors.push('ข้อ 2.1 น้ำหนัก: กรอกน้ำหนัก (กก.)');
        bmi = bmiOf(weight, height);
        if (bmi !== null) {
            if (bmi < 8 || bmi > 90) errors.push(`BMI ${bmi} ผิดปกติ ตรวจน้ำหนัก/ส่วนสูงอีกครั้ง`);
            else items.bmi = bmiScore(bmi);
        }
    }

    for (const [key, spec] of Object.entries(NAF_SINGLE)) {
        if (key === 'weight_method') continue;
        const opt = spec.options.find(o => o.value === (x as Record<string, unknown>)[key]);
        if (!opt) { errors.push(`ข้อ ${spec.title}: เลือก 1 ช่อง`); items[key] = null; }
        else items[key] = opt.score;
    }

    for (const [key, spec] of Object.entries(NAF_MULTI)) {
        const picked = ((x as Record<string, unknown>)[key] as string[] | null | undefined) ?? [];
        const opts = picked.map(v => spec.options.find(o => o.value === v));
        if (!picked.length) { errors.push(`ข้อ ${spec.title}: เลือกอย่างน้อย 1 ช่อง`); items[key] = null; continue; }
        if (opts.some(o => !o)) { errors.push(`ข้อ ${spec.title}: ตัวเลือกไม่ถูกต้อง`); items[key] = null; continue; }
        if (picked.includes('normal') && picked.length > 1) { errors.push(`ข้อ ${spec.title}: "ปกติ" เลือกคู่กับอาการอื่นไม่ได้`); items[key] = null; continue; }
        items[key] = opts.reduce((s, o) => s + o!.score, 0);
    }

    const diseases = x.diseases ?? [];
    const dOpts = diseases.map(v => NAF_DISEASES.find(o => o.value === v));
    if (dOpts.some(o => !o)) errors.push('ข้อ 8: ตัวเลือกโรคไม่ถูกต้อง');
    if (diseases.includes('other_3') && !String(x.disease_other_3 ?? '').trim()) errors.push('ข้อ 8: ระบุชื่อโรค "อื่นๆ" (3 คะแนน)');
    if (diseases.includes('other_6') && !String(x.disease_other_6 ?? '').trim()) errors.push('ข้อ 8: ระบุชื่อโรค "อื่นๆ" (6 คะแนน)');
    items.disease = dOpts.reduce((s, o) => s + (o?.score ?? 0), 0);

    const total = Object.values(items).reduce<number>((s, v) => s + (v ?? 0), 0);
    return { items, bmi, total, level: nafLevelOf(total), errors, warnings };
};
