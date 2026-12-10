/**
 * ผลประเมิน NAF ↔ รหัส ICD-10 ภาวะทุพโภชนาการ (E40–E46) ที่ลงใน HIS
 *
 * รหัสที่ควรลงตามระดับ NAF (ระดับรุนแรงที่สุดใน admit นี้):
 *   C (Severe)   → E43 (หรือ E40–E42 ที่ระบุชนิด)
 *   B (Moderate) → E44.0
 *   A (Normal–Mild) → ไม่ต้องลงรหัส (ถ้าลง E44.1 Mild ก็สอดคล้อง)
 * HOSxP เก็บรหัสไม่มีจุด: E440, E441
 *
 * ใช้ร่วมกันระหว่างตารางและรายละเอียดรายคน ให้สถานะตรงกันเสมอ
 */

export type NafLevel = 'A' | 'B' | 'C';

export const IS_E4 = (code: string) => /^E4[0-6]/.test(code.toUpperCase());

/** รหัสที่แนะนำตามระดับ (แสดงผล) */
export const EXPECTED_CODE: Record<NafLevel, { code: string | null; label: string }> = {
    C: { code: 'E43', label: 'E43 Severe protein-energy malnutrition' },
    B: { code: 'E44.0', label: 'E44.0 Moderate protein-energy malnutrition' },
    A: { code: null, label: 'ไม่ต้องลงรหัส' },
};

/** รหัสนี้สอดคล้องกับระดับ NAF หรือไม่ */
export const codeMatches = (level: NafLevel, raw: string) => {
    const c = raw.toUpperCase().replace('.', '');
    if (level === 'C') return /^E4[0-3]/.test(c);
    if (level === 'B') return c === 'E440';
    return c === 'E441';
};

/** อ่านรหัสแบบมีจุดให้คนอ่าน: E440 → E44.0 */
export const dotted = (raw: string) => {
    const c = raw.toUpperCase();
    return c.length > 3 && !c.includes('.') ? `${c.slice(0, 3)}.${c.slice(3)}` : c;
};

/**
 * สถานะการลงรหัสของผู้ป่วย 1 AN
 *  his_unknown        อ่าน HIS ไม่ได้
 *  not_required       ระดับ A ไม่มีรหัส E40–E46 (หรือมี E44.1)
 *  coded_match        B/C มีรหัสตรงระดับ
 *  coded_review       มีรหัส E40–E46 แต่ไม่ตรงระดับ NAF → ควรทบทวน
 *  pending_admitted   B/C ยังนอนอยู่ ยังไม่มีรหัส
 *  missing_discharged B/C จำหน่ายแล้ว ยังไม่มีรหัส → ผลงานตกหล่น
 */
export type CodingStatus = 'his_unknown' | 'not_required' | 'coded_match' | 'coded_review' | 'pending_admitted' | 'missing_discharged';

export const codingStatus = (o: { worst: NafLevel; codes: string[] | null; discharged: boolean }): CodingStatus => {
    if (o.codes === null) return 'his_unknown';
    const e4 = o.codes.filter(IS_E4);
    if (e4.length) return e4.some(c => codeMatches(o.worst, c)) ? (o.worst === 'A' ? 'not_required' : 'coded_match') : 'coded_review';
    if (o.worst === 'A') return 'not_required';
    return o.discharged ? 'missing_discharged' : 'pending_admitted';
};
