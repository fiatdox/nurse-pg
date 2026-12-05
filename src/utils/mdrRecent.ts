import { RowDataPacket } from 'mysql2';
import { his } from '../db';
import { sanitizeHTML } from './sanitize';
import { padHn } from './hn';
import { groupOf } from '../controllers/icAnalyticsController';
import { sourceOf } from './specimen';

/*
  ผลเพาะเชื้อดื้อยาล่าสุดของผู้ป่วยกลุ่มหนึ่ง (หน้าทะเบียนผู้ป่วยในหอ)

  นิยามเดียวกับงาน IC (icAnalyticsController): แถวเชื้อ ResultName 'or%' ที่มีวงเล็บกลุ่มดื้อยาต่อท้าย
  เช่น "Klebsiella pneumoniae(CRE,ESCR)" นับตามวันยืนยันผลย้อนหลัง MDR_DAYS วัน

  t_interface_result_bacteria มีดัชนี idx_hn — ค้นด้วยรายชื่อ HN ของหอจึงอ่านแค่ไม่กี่แถว
  อ่านอย่างเดียว ถ้า HIS ช้าหรือล่ม คืน null ให้หน้าจอแสดงรายชื่อได้ตามปกติ (แค่ไม่มีป้าย)
*/
export const MDR_DAYS = 90;
const TIMEOUT_MS = 4000;

export interface MdrHit {
    /** กลุ่มดื้อยาที่ด่วนที่สุดของผลนี้ (CRE / CRAB / CRPA / VRE / MRSA / ESCR / MDR / OTHER) */
    group: string;
    /** ข้อความในวงเล็บตามที่แล็บรายงาน เช่น "CRE,ESCR" */
    resistance: string;
    organism: string;
    /** สิ่งส่งตรวจตามที่แล็บรายงาน เช่น "Blood II", "Stool (ICS)", "PDF(CAPD)" */
    specimen: string;
    /** แหล่งเชื้อแบบย่อสำหรับป้าย: Blood I/II/III → Blood, Stool (ICS) → Stool */
    source: string;
    /** ตำแหน่งที่เก็บ (ข้อความอิสระจากแล็บ) เช่น c-line, PCN Rt., bed sore — ไม่มี = '' */
    site: string;
    confirm_date: string;
}

export { sourceOf } from './specimen';

/** กลุ่มที่ต้องแยกผู้ป่วยทันที — ใช้เรียงให้ขึ้นก่อน */
const RANK = ['CRE', 'CRAB', 'CRPA', 'VRE', 'MRSA', 'ESCR', 'MDR', 'OTHER'];

export const loadRecentMdr = async (hns: string[]): Promise<Map<string, MdrHit[]> | null> => {
    const keys = [...new Set(hns.filter(Boolean).map(h => padHn(String(h))))];
    const out = new Map<string, MdrHit[]>();
    if (keys.length === 0) return out;

    const sql = `
        SELECT a.HN AS hn
              ,DATE_FORMAT(a.ConfirmDate, '%Y-%m-%d')                                   AS confirm_date
              ,a.Specimen                                                               AS specimen
              ,a.SpecimenSite                                                           AS site
              ,TRIM(SUBSTRING_INDEX(a.ResultValue, '(', 1))                             AS organism
              ,TRIM(SUBSTRING_INDEX(SUBSTRING_INDEX(a.ResultValue, '(', -1), ')', 1))   AS resistance
        FROM t_interface_result_bacteria a
        WHERE a.HN IN (${keys.map(() => '?').join(',')})
          AND a.ResultName LIKE 'or%'
          AND a.ResultValue LIKE '%(%)%'
          AND a.ConfirmDate >= DATE_SUB(CURDATE(), INTERVAL ${MDR_DAYS} DAY)
        ORDER BY a.ConfirmDate DESC
    `;
    try {
        const [rows] = await Promise.race([
            his.execute<RowDataPacket[]>(sql, keys),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('HIS timeout')), TIMEOUT_MS)),
        ]);
        for (const r of rows) {
            const hn = padHn(String(r.hn ?? ''));
            const resistance = sanitizeHTML(String(r.resistance ?? '').trim()) ?? '';
            const organism = sanitizeHTML(String(r.organism ?? '').trim()) || 'ไม่ระบุเชื้อ';
            const specimen = sanitizeHTML(String(r.specimen ?? '').trim()) || 'ไม่ระบุ';
            const source = sourceOf(specimen);
            const list = out.get(hn) ?? [];
            /* เพาะเชื้อซ้ำจากแหล่งเดิมได้เชื้อเดิม — เก็บครั้งล่าสุดครั้งเดียว (เรียงล่าสุดก่อนแล้ว)
               เชื้อเดียวกันแต่คนละแหล่ง (เช่น Urine กับ Blood) เก็บทั้งคู่ เพราะความหมายทางคลินิกต่างกัน */
            if (list.some(x => x.organism === organism && x.resistance === resistance && x.source === source)) continue;
            list.push({
                group: groupOf(resistance),
                resistance,
                organism,
                specimen,
                source,
                site: (sanitizeHTML(String(r.site ?? '').trim()) ?? '').slice(0, 60),
                confirm_date: String(r.confirm_date),
            });
            out.set(hn, list);
        }
        for (const list of out.values()) list.sort((a, b) => RANK.indexOf(a.group) - RANK.indexOf(b.group) || b.confirm_date.localeCompare(a.confirm_date));
        return out;
    } catch (error) {
        console.error('Load recent MDR error:', error instanceof Error ? error.message : error);
        return null;
    }
};
