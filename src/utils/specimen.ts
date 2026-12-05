/**
 * สิ่งส่งตรวจแบบย่อ: ตัดเลขขวดเลือด (I, II, III) และวงเล็บท้าย เพื่อรวมเป็นแหล่งเดียวกัน
 * "Blood II" → "Blood", "Stool (ICS)" → "Stool", "PDF(CAPD)" → "PDF"
 * ฝั่งหน้าจอมีตัวเดียวกันที่ app/components/ic/specimen.ts ต้องแก้คู่กัน
 */
export const sourceOf = (specimen: string) =>
    specimen.replace(/\s*\(.*\)\s*$/, '').replace(/\s+(I{1,3}|IV)$/i, '').trim() || 'ไม่ระบุ';
