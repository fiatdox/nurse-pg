import { his } from '../db';

/**
 * ข้อมูลประกอบการสั่งอาหารจาก HIS (อ่านอย่างเดียว)
 *
 * รหัสโรคที่เกี่ยวกับอาหาร จาก iptdiag ของ admit นี้ + ovstdiag ย้อนหลัง 2 ปี
 *    ใช้แค่ "แนะนำ" หมวดอาหารเฉพาะโรค พยาบาลต้องกดเลือกเอง ระบบไม่เลือกแทน
 *    เพราะรหัสใน iptdiag ระหว่างนอนยังลงไม่ครบ (ราวครึ่งหนึ่งของผู้ป่วยที่ยังนอนอยู่)
 *    จึงต้องอาศัยประวัติ OPD ด้วย
 *
 * ประเภทห้อง (สามัญ/พิเศษ/VIP) พยาบาลเลือกเองที่หน้าสั่ง ไม่ดึงจาก HIS เพราะเมนูแยกตามห้องไว้แล้ว
 *
 * HIS ล่มหรือช้าต้องไม่ทำให้สั่งอาหารไม่ได้ ผู้เรียกจะได้ Map ว่าง
 */

/*
  กลุ่มรหัส ICD-10 → ชื่อหมวดใน diet_categories
  ถ้าเปลี่ยนชื่อหมวดในตาราง ต้องแก้ที่นี่ด้วย (หมวดที่ไม่มีในตารางจะถูกตัดทิ้งที่หน้าจอ)
*/
const DX_RULES: { test: (icd: string) => boolean, category: string, label: string }[] = [
    { test: c => /^E1[0-4]/.test(c), category: 'เบาหวาน', label: 'DM' },
    { test: c => /^I1[0-5]/.test(c), category: 'จืด', label: 'HT' },
    { test: c => /^M10/.test(c), category: 'เก๊าต์', label: 'Gout' },
    { test: c => /^E78/.test(c), category: 'Low fat', label: 'ไขมันสูง' },
    { test: c => /^N18/.test(c), category: 'จืด', label: 'CKD' },
];
/* กรองใน HIS ให้ตรงกับ DX_RULES — เพิ่มกฎใหม่ต้องเพิ่มคำนำหน้ารหัสที่นี่ด้วย */
const DX_SQL = `(icd10 LIKE 'E1%' OR icd10 LIKE 'I1%' OR icd10 LIKE 'M10%' OR icd10 LIKE 'E78%' OR icd10 LIKE 'N18%')`;

export interface DietHint { icd: string, label: string, category: string, source: 'ipd' | 'opd' }
export interface PatientFoodInfo { dx_hints: DietHint[] }

export const getPatientFoodInfo = async (rows: { an: string, hn: string }[]) => {
    const out = new Map<string, PatientFoodInfo>();
    const ans = [...new Set(rows.map(r => r.an).filter(Boolean))];
    const hns = [...new Set(rows.map(r => r.hn).filter(Boolean))];
    if (ans.length === 0) return out;

    try {
        const [[ipd], [opd]] = await Promise.all([
            his.query(
                `SELECT DISTINCT an, icd10 FROM iptdiag
                 WHERE an IN (?) AND ${DX_SQL}`, [ans]),
            hns.length ? his.query(
                `SELECT DISTINCT hn, icd10 FROM ovstdiag
                 WHERE hn IN (?) AND vstdate >= CURDATE() - INTERVAL 2 YEAR
                   AND ${DX_SQL}`, [hns])
                : Promise.resolve([[]]),
        ]) as unknown as [[any[]], [any[]]];

        const ipdByAn = new Map<string, string[]>();
        for (const d of ipd) ipdByAn.set(String(d.an), [...(ipdByAn.get(String(d.an)) ?? []), String(d.icd10)]);
        const opdByHn = new Map<string, string[]>();
        for (const d of opd) opdByHn.set(String(d.hn), [...(opdByHn.get(String(d.hn)) ?? []), String(d.icd10)]);

        for (const r of rows) {
            const hints = new Map<string, DietHint>();
            // admit นี้มาก่อน OPD เพราะเป็นข้อมูลล่าสุดของการนอนครั้งนี้
            for (const [source, codes] of [['ipd', ipdByAn.get(r.an) ?? []], ['opd', opdByHn.get(r.hn) ?? []]] as const) {
                for (const icd of codes) {
                    const rule = DX_RULES.find(x => x.test(icd));
                    if (rule && !hints.has(rule.category)) hints.set(rule.category, { icd, label: rule.label, category: rule.category, source });
                }
            }
            out.set(r.an, { dx_hints: [...hints.values()] });
        }
    } catch (error) {
        console.error('HIS food info error (สั่งอาหารต่อได้ แต่ไม่มีคำแนะนำจากรหัสโรค):', error);
    }
    return out;
};
