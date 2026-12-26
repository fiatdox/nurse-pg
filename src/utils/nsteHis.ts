import type { RowDataPacket } from 'mysql2/promise';
import { his } from '../db';
import { LAB_CODES } from '../controllers/nutritionOpdController';
import { sanitizeHTML } from './sanitize';

/**
 * NSTE-CARE: ข้อมูลที่ดึงจาก HIS (HOSxP) อัตโนมัติ — อ่านอย่างเดียว
 *
 * ตรวจกับฐานจริง ธ.ค. 2569:
 *   hs Troponin I = lab_items_code 1054 (ng/L) ผลเป็นตัวเลข 99% มีเวลาสั่ง/รับ/รายงานครบ · Troponin T = 126 (แทบไม่ใช้)
 *   Echo = xray_items_code 539 (xray_report: request/examined/report)
 *   เวลามาถึง ER = er_regist.enter_er_time (มีทุก visit) · triage_datetime ไม่ได้ใช้
 *   ECG: HIS มีแค่ค่าบริการ EKG ไม่มีเวลาทำจริงหรือผลอ่าน → ต้องกรอกใน F2
 *   CAG: ไม่มีการคิดค่า CAG ใน HIS ในรอบปี (ทำที่อื่น) → ต้องกรอกใน F9
 */

export const TROP_CODES = [1054, 126];
export const TARGET_ICD = ['R074', 'I200', 'I214'];

const s = (v: unknown) => (v == null ? null : String(v));
const clean = (v: unknown) => (v == null ? null : sanitizeHTML(String(v)));
/** ผลแล็บเช่น ">26643.0" หรือ "<1.5" — ห้ามผ่าน sanitizeHTML เพราะจะกลายเป็น &gt; · หน้าจอ (React) escape ให้อยู่แล้ว */
const resultText = (v: unknown) => (v == null ? null : String(v).trim());
const numOf = (v: unknown): number | null => {
    const m = String(v ?? '').trim().match(/^[<>]?\s*(\d+(?:\.\d+)?)$/);
    return m ? Number(m[1]) : null;
};
const dt = (d: unknown, t: unknown) => (d ? `${String(d)}${t ? ` ${String(t).slice(0, 5)}` : ''}` : null);

const ageAt = (birthday: string | null, at: string) => {
    if (!birthday) return null;
    const b = new Date(`${birthday}T00:00:00`), d = new Date(`${at}T00:00:00`);
    let y = d.getFullYear() - b.getFullYear();
    if (d.getMonth() < b.getMonth() || (d.getMonth() === b.getMonth() && d.getDate() < b.getDate())) y--;
    return y >= 0 && y < 150 ? y : null;
};
const sexOf = (v: unknown) => (v === '1' ? 'ชาย' : v === '2' ? 'หญิง' : null);

/* ---------- เกณฑ์ปกติ Troponin (จาก lab_items_normal_value ของ HIS) ---------- */

/**
 * ค่าปกติอ่านจาก HIS ให้ตรงกับที่ห้องแล็บตั้งไว้ เช่น 1054 = "M : <19.8 ,F : <11.6" (ng/L)
 * รองรับ "M:<x, F:<y" และ "<x" (ใช้ทั้งสองเพศ) · อ่านไม่ออก = ไม่ระบุสี
 */
type TropRef = { M: number | null; F: number | null };
let tropRefCache: { at: number; map: Map<number, TropRef> } | null = null;
const parseRef = (txt: string): TropRef => {
    const num = (re: RegExp) => { const m = txt.match(re); return m ? Number(m[1]) : null; };
    const male = num(/\bM\s*:?\s*[<≤]?\s*=?\s*(\d+(?:\.\d+)?)/i);
    const female = num(/\bF\s*:?\s*[<≤]?\s*=?\s*(\d+(?:\.\d+)?)/i);
    if (male !== null || female !== null) return { M: male, F: female };
    const any = num(/^\s*[<≤]\s*=?\s*(\d+(?:\.\d+)?)\s*$/);
    return { M: any, F: any };
};
const tropRefs = async () => {
    if (tropRefCache && Date.now() - tropRefCache.at < 3600_000) return tropRefCache.map;
    const [rows] = await his.query<RowDataPacket[]>(
        `SELECT lab_items_code, lab_items_normal_value FROM lab_items WHERE lab_items_code IN (?)`, [TROP_CODES]);
    const map = new Map(rows.map(r => [Number(r.lab_items_code), parseRef(String(r.lab_items_normal_value ?? ''))]));
    tropRefCache = { at: Date.now(), map };
    return map;
};
export type TropFlag = 'normal' | 'high' | 'very_high';
/** ระดับของค่า: ไม่เกินเกณฑ์ / สูงกว่าเกณฑ์ / สูงตั้งแต่ 5 เท่าของเกณฑ์ขึ้นไป */
const tropFlag = (refs: Map<number, TropRef>, code: unknown, sexCode: unknown, value: unknown) => {
    const ref = refs.get(Number(code));
    const upper = !ref ? null : sexCode === '1' ? ref.M : sexCode === '2' ? ref.F : (ref.M !== null && ref.F !== null ? Math.min(ref.M, ref.F) : ref.M ?? ref.F);
    const val = numOf(value);
    const flag: TropFlag | null = upper === null || val === null ? null : val >= upper * 5 ? 'very_high' : val >= upper ? 'high' : 'normal';
    return { ref_upper: upper, flag };
};

/* ---------- ยาที่ติดตาม (จัดกลุ่มจากชื่อใน drugitems) ---------- */

export const DRUG_CLASSES = ['aspirin', 'p2y12', 'anticoag', 'statin', 'beta_blocker', 'acei_arb'] as const;
export type DrugClass = typeof DRUG_CLASSES[number];
const CLASS_RE: Record<DrugClass, RegExp> = {
    aspirin: /aspirin|\basa\b|coplavix/i,
    p2y12: /clopidogrel|plavix|ticagrelor|brilinta|prasugrel|effient/i,
    anticoag: /enoxaparin|clexane|fondaparinux|arixtra|heparin/i,
    statin: /atorvastatin|simvastatin|rosuvastatin|pravastatin|pitavastatin/i,
    beta_blocker: /metoprolol|bisoprolol|carvedilol|atenolol|propranolol|nebivolol/i,
    acei_arb: /enalapril|lisinopril|ramipril|captopril|perindopril|losartan|valsartan|candesartan|irbesartan|telmisartan/i,
};
const SQL_RE = 'aspirin|asa|coplavix|clopidogrel|plavix|ticagrelor|brilinta|prasugrel|effient|enoxaparin|clexane|fondaparinux|arixtra|heparin|statin|metoprolol|bisoprolol|carvedilol|atenolol|propranolol|nebivolol|pril|sartan';

let drugCache: { at: number; map: Map<string, { name: string; classes: DrugClass[] }> } | null = null;
const trackedDrugs = async () => {
    if (drugCache && Date.now() - drugCache.at < 3600_000) return drugCache.map;
    const [rows] = await his.query<RowDataPacket[]>(`SELECT icode, name, strength FROM drugitems WHERE LOWER(name) REGEXP ?`, [SQL_RE]);
    const map = new Map<string, { name: string; classes: DrugClass[] }>();
    for (const r of rows) {
        const name = `${String(r.name ?? '').trim()}${r.strength ? ` ${String(r.strength).trim()}` : ''}`;
        const classes = DRUG_CLASSES.filter(c => CLASS_RE[c].test(name));
        if (classes.length) map.set(String(r.icode), { name, classes });
    }
    drugCache = { at: Date.now(), map };
    return map;
};

/* ---------- รายชื่อที่ระบบเสนอให้เปิดเคส ---------- */

export interface Candidate {
    vn: string; hn: string; an: string | null; name: string; sex: string | null; age_y: number | null;
    visit_date: string; arrive_at: string | null; entry_point: 'ER' | 'OPD'; clinic: string | null;
    trop_first: { value: string | null; order_at: string | null; ref_upper: number | null; flag: TropFlag | null } | null;
    icd10: string[]; trigger: 'troponin' | 'icd';
    /** Troponin ทุกครั้งของวันที่มาและวันถัดไป (ช่วงตรวจซ้ำ 0/1–3 ชม.) */
    trop_series: { count: number; max: { value: string | null; ref_upper: number | null; flag: TropFlag | null } | null; delta_pct: number | null; last_at: string | null };
    /** สัญญาณชีพแรกรับ (opdscreen) */
    vitals: { bps: number | null; bpd: number | null; pulse: number | null; rr: number | null; o2sat: number | null } | null;
    /** รับไว้ในโรงพยาบาล */
    admit: { ward: string | null; admit_at: string | null } | null;
}

/** visit ของวันที่เลือกที่สั่ง Troponin จาก OPD/ER หรือได้รหัส R07.4 / I20.0 / I21.4 */
export const candidatesOn = async (date: string): Promise<Candidate[]> => {
    const [trop] = await his.query<RowDataPacket[]>(
        `SELECT h.vn, MIN(CONCAT(DATE_FORMAT(h.order_date, '%Y-%m-%d'), ' ', TIME_FORMAT(h.order_time, '%H:%i'))) AS order_at,
                SUBSTRING_INDEX(GROUP_CONCAT(o.lab_order_result ORDER BY h.order_date, h.order_time), ',', 1) AS first_value,
                SUBSTRING_INDEX(GROUP_CONCAT(o.lab_items_code ORDER BY h.order_date, h.order_time), ',', 1) AS first_code
         FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
         WHERE h.order_date = ? AND h.department = 'OPD' AND o.lab_items_code IN (?)
         GROUP BY h.vn`, [date, TROP_CODES]);
    /*
      ผู้ป่วยที่รับไว้แล้วค่อยสั่ง Troponin (lab_head.vn = AN, department = IPD) — ส่วนใหญ่มาทาง ER
      นับเฉพาะที่สั่งภายใน 1 วันหลังรับไว้ (ตัดผู้ป่วยในที่ตรวจด้วยเหตุอื่นระหว่างนอน) แล้วผูกกลับไปที่ visit ต้นทาง (ipt.vn)
    */
    const [tropIpd] = await his.query<RowDataPacket[]>(
        `SELECT i.vn, MIN(CONCAT(DATE_FORMAT(h.order_date, '%Y-%m-%d'), ' ', TIME_FORMAT(h.order_time, '%H:%i'))) AS order_at,
                SUBSTRING_INDEX(GROUP_CONCAT(o.lab_order_result ORDER BY h.order_date, h.order_time), ',', 1) AS first_value,
                SUBSTRING_INDEX(GROUP_CONCAT(o.lab_items_code ORDER BY h.order_date, h.order_time), ',', 1) AS first_code
         FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
         JOIN ipt i ON i.an = h.vn
         WHERE h.order_date = ? AND h.department = 'IPD' AND o.lab_items_code IN (?)
           AND DATEDIFF(h.order_date, i.regdate) BETWEEN 0 AND 1 AND i.vn IS NOT NULL AND i.vn <> ''
         GROUP BY i.vn`, [date, TROP_CODES]);
    const [dx] = await his.query<RowDataPacket[]>(
        `SELECT vn, GROUP_CONCAT(DISTINCT icd10 ORDER BY icd10) AS codes FROM ovstdiag
         WHERE vstdate = ? AND icd10 IN (?) GROUP BY vn`, [date, TARGET_ICD]);
    const tropBy = new Map(trop.map(r => [String(r.vn), r]));
    for (const r of tropIpd) {
        const cur = tropBy.get(String(r.vn));
        if (!cur || String(r.order_at) < String(cur.order_at)) tropBy.set(String(r.vn), r);
    }
    const dxBy = new Map(dx.map(r => [String(r.vn), String(r.codes ?? '').split(',').filter(Boolean)]));
    const vns = [...new Set([...tropBy.keys(), ...dxBy.keys()])].filter(Boolean);
    if (!vns.length) return [];
    const [visits] = await his.query<RowDataPacket[]>(
        `SELECT o.vn, o.hn, o.an, DATE_FORMAT(o.vstdate, '%Y-%m-%d') AS vstdate, TIME_FORMAT(o.vsttime, '%H:%i') AS vsttime,
                k.department AS clinic, CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS name,
                p.sex, DATE_FORMAT(p.birthday, '%Y-%m-%d') AS birthday,
                DATE_FORMAT(e.enter_er_time, '%Y-%m-%d %H:%i') AS er_at
         FROM ovst o
         LEFT JOIN patient p ON p.hn = o.hn
         LEFT JOIN kskdepartment k ON k.depcode = o.main_dep
         LEFT JOIN er_regist e ON e.vn = o.vn
         WHERE o.vn IN (?)
         ORDER BY o.vsttime`, [vns]);
    const refs = await tropRefs();
    const hns = [...new Set(visits.map(v => String(v.hn)))];
    const ans = visits.map(v => s(v.an)).filter((x): x is string => !!x);
    const [series, vit, adm] = await Promise.all([
        hns.length ? his.query<RowDataPacket[]>(
            `SELECT h.hn, o.lab_items_code, o.lab_order_result,
                    DATE_FORMAT(h.order_date, '%Y-%m-%d') AS od, TIME_FORMAT(h.order_time, '%H:%i') AS ot
             FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
             WHERE h.hn IN (?) AND o.lab_items_code IN (?) AND h.order_date BETWEEN ? AND ?
             ORDER BY h.order_date, h.order_time, h.lab_order_number`, [hns, TROP_CODES, date, addDays(date, 1)]).then(r => r[0]) : [],
        his.query<RowDataPacket[]>(
            `SELECT vn, bps, bpd, pulse, rr, o2sat FROM opdscreen WHERE vn IN (?)`, [vns]).then(r => r[0]),
        ans.length ? his.query<RowDataPacket[]>(
            `SELECT i.an, w.name AS ward_name, DATE_FORMAT(i.regdate, '%Y-%m-%d') AS rd, TIME_FORMAT(i.regtime, '%H:%i') AS rt
             FROM ipt i LEFT JOIN ward w ON w.ward = i.ward WHERE i.an IN (?)`, [ans]).then(r => r[0]) : [],
    ]);
    const seriesBy = new Map<string, RowDataPacket[]>();
    for (const r of series) {
        const k = String(r.hn);
        if (!seriesBy.has(k)) seriesBy.set(k, []);
        seriesBy.get(k)!.push(r);
    }
    const vitBy = new Map(vit.map(r => [String(r.vn), r]));
    const admBy = new Map(adm.map(r => [String(r.an), r]));
    const n = (x: unknown) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
    const seriesOf = (hn: string, sex: string | null): Candidate['trop_series'] => {
        const rows = (seriesBy.get(hn) ?? []).filter(r => r.lab_order_result != null && String(r.lab_order_result).trim() !== '');
        if (!rows.length) return { count: 0, max: null, delta_pct: null, last_at: null };
        let top = rows[0], topVal = numOf(rows[0].lab_order_result);
        for (const r of rows) {
            const v = numOf(r.lab_order_result);
            if (v !== null && (topVal === null || v > topVal)) { top = r; topVal = v; }
        }
        const first = numOf(rows[0].lab_order_result);
        const last = rows[rows.length - 1];
        return {
            count: rows.length,
            max: { value: resultText(top.lab_order_result), ...tropFlag(refs, top.lab_items_code, sex, top.lab_order_result) },
            delta_pct: rows.length > 1 && first !== null && first > 0 && topVal !== null ? Math.round(((topVal - first) / first) * 1000) / 10 : null,
            last_at: dt(last.od, last.ot),
        };
    };
    return visits.map(v => {
        const vn = String(v.vn), t = tropBy.get(vn), codes = dxBy.get(vn) ?? [];
        const sv = vitBy.get(vn), ad = v.an ? admBy.get(String(v.an)) : undefined;
        return {
            trop_series: seriesOf(String(v.hn), s(v.sex)),
            vitals: sv ? { bps: n(sv.bps), bpd: n(sv.bpd), pulse: n(sv.pulse), rr: n(sv.rr), o2sat: n(sv.o2sat) } : null,
            admit: ad ? { ward: clean(ad.ward_name), admit_at: dt(ad.rd, ad.rt) } : null,
            vn, hn: String(v.hn), an: s(v.an), name: String(clean(v.name) ?? '').trim(), sex: sexOf(v.sex),
            age_y: ageAt(s(v.birthday), String(v.vstdate)), visit_date: String(v.vstdate),
            arrive_at: s(v.er_at) ?? dt(v.vstdate, v.vsttime), entry_point: v.er_at ? 'ER' : 'OPD', clinic: clean(v.clinic),
            trop_first: t ? { value: resultText(t.first_value), order_at: s(t.order_at), ...tropFlag(refs, t.first_code, s(v.sex), t.first_value) } : null,
            icd10: codes, trigger: t ? 'troponin' : 'icd',
        };
    });
};

/** ข้อมูลตั้งต้นของ visit สำหรับเปิดเคส */
export const visitForCase = async (vn: string) => {
    const [r] = await his.query<RowDataPacket[]>(
        `SELECT o.vn, o.hn, o.an, DATE_FORMAT(o.vstdate, '%Y-%m-%d') AS vstdate, TIME_FORMAT(o.vsttime, '%H:%i') AS vsttime,
                DATE_FORMAT(e.enter_er_time, '%Y-%m-%d %H:%i') AS er_at,
                (SELECT GROUP_CONCAT(DISTINCT d.icd10) FROM ovstdiag d WHERE d.vn = o.vn AND d.icd10 IN (?)) AS codes,
                (EXISTS (SELECT 1 FROM lab_head h JOIN lab_order lo ON lo.lab_order_number = h.lab_order_number
                         WHERE h.vn = o.vn AND lo.lab_items_code IN (?))
                 /* เกณฑ์เดียวกับ candidatesOn: รับไว้แล้วสั่ง Troponin ทาง IPD (lab_head.vn = AN) ภายใน 1 วันหลังรับ */
                 OR EXISTS (SELECT 1 FROM ipt i JOIN lab_head h ON h.vn = i.an AND h.department = 'IPD'
                            JOIN lab_order lo ON lo.lab_order_number = h.lab_order_number
                            WHERE i.vn = o.vn AND lo.lab_items_code IN (?)
                              AND DATEDIFF(h.order_date, i.regdate) BETWEEN 0 AND 1)) AS has_trop
         FROM ovst o LEFT JOIN er_regist e ON e.vn = o.vn
         WHERE o.vn = ? LIMIT 1`, [TARGET_ICD, TROP_CODES, TROP_CODES, vn]);
    if (!r.length) return null;
    const v = r[0];
    const codes = String(v.codes ?? '').split(',').filter(Boolean);
    return {
        vn: String(v.vn), hn: String(v.hn), an: s(v.an), visit_date: String(v.vstdate),
        arrive_at: s(v.er_at) ?? dt(v.vstdate, v.vsttime),
        entry_point: (v.er_at ? 'ER' : 'OPD') as 'ER' | 'OPD',
        initial_icd10: TARGET_ICD.find(c => codes.includes(c)) ?? null,
        trigger: (Number(v.has_trop) ? 'troponin' : codes.length ? 'icd' : 'manual') as 'troponin' | 'icd' | 'manual',
    };
};

/** ชื่อผู้ป่วยหลาย HN (หน้ารายการเคส) */
export const namesOf = async (hns: string[]) => {
    if (!hns.length) return new Map<string, { name: string; sex: string | null; birthday: string | null }>();
    const [rows] = await his.query<RowDataPacket[]>(
        `SELECT hn, CONCAT(COALESCE(pname,''), COALESCE(fname,''), ' ', COALESCE(lname,'')) AS name, sex, DATE_FORMAT(birthday, '%Y-%m-%d') AS birthday
         FROM patient WHERE hn IN (?)`, [hns]);
    return new Map(rows.map(r => [String(r.hn), { name: String(clean(r.name) ?? '').trim(), sex: sexOf(r.sex), birthday: s(r.birthday) }]));
};

/* ---------- ผล Troponin ที่เพิ่งออก (ใช้แจ้งเตือนเข้ากลุ่ม LINE) ---------- */

/**
 * ชื่อแบบปกปิดสำหรับข้อความที่ออกนอกโรงพยาบาล: "นายสมชาย ใจดี" → "นายสมช*** ****"
 * แสดงคำนำหน้า + ต้นชื่อไม่เกิน 3 ตัว และเหลือปิดไว้อย่างน้อย 1 ตัวเสมอ · จำนวน * คงที่ ไม่บอกความยาวชื่อ
 * นับเป็นตัวที่ตาเห็น (สระ/วรรณยุกต์ติดไปกับพยัญชนะ) ไม่ตัดกลางตัว
 */
export const maskName = (pname: unknown, fname: unknown): string | null => {
    const first = String(fname ?? '').trim();
    if (!first) return null;
    const chars = first.match(/[^\p{M}ำ][\p{M}ำ]*/gu) ?? [];
    return `${String(pname ?? '').trim()}${chars.slice(0, Math.max(0, Math.min(3, chars.length - 1))).join('')}*** ****`;
};

export interface TropResult {
    /** ปกปิดแล้ว (maskName) — ชื่อเต็มไม่ออกจากฟังก์ชันนี้ */
    masked_name: string | null;
    /** ใช้ใน log ของเซิร์ฟเวอร์เท่านั้น ห้ามใส่ในข้อความที่ส่งออก */
    hn: string;
    vn: string; lab_order_number: string; lab_items_code: number; value: string; value_num: number;
    ref_upper: number; flag: 'high' | 'very_high'; unit: string | null;
    order_at: string | null; report_at: string; arrive_at: string | null;
    sex: string | null; age_y: number | null; entry_point: 'ER' | 'OPD';
    /** หอผู้ป่วยถ้ารับไว้แล้ว ไม่งั้นเป็น ER หรือชื่อคลินิก */
    location: string; bed: string | null;
    prev: { value: string; value_num: number; order_at: string | null } | null;
}

/**
 * ผล Troponin ที่ห้องแล็บยืนยันแล้วภายใน N ชั่วโมงล่าสุด และสูงกว่าเกณฑ์ตามเพศ — เรียงเวลาสั่งเก่าไปใหม่
 * เกณฑ์ visit เดียวกับ candidatesOn: OPD/ER หรือผู้ป่วยในที่สั่งภายใน 1 วันหลังรับไว้
 * ไม่คืนชื่อเต็มโดยตั้งใจ ผลนี้ใช้ทำข้อความส่งออกนอกโรงพยาบาล (hn มีไว้ลง log ในเซิร์ฟเวอร์เท่านั้น)
 */
export const recentHighTroponin = async (hours: number): Promise<TropResult[]> => {
    const [rows] = await his.query<RowDataPacket[]>(
        `SELECT h.lab_order_number, h.hn, o.lab_items_code, o.lab_order_result, li.lab_items_unit,
                DATE_FORMAT(h.order_date, '%Y-%m-%d') AS od, TIME_FORMAT(h.order_time, '%H:%i') AS ot,
                DATE_FORMAT(h.report_date, '%Y-%m-%d') AS pd, TIME_FORMAT(h.report_time, '%H:%i') AS pt,
                v.vn, DATE_FORMAT(v.vstdate, '%Y-%m-%d') AS vstdate, TIME_FORMAT(v.vsttime, '%H:%i') AS vsttime,
                DATE_FORMAT(e.enter_er_time, '%Y-%m-%d %H:%i') AS er_at, k.department AS clinic,
                p.pname, p.fname, p.sex, DATE_FORMAT(p.birthday, '%Y-%m-%d') AS birthday, w.name AS ward_name, a.bedno
         FROM lab_head h
         JOIN lab_order o ON o.lab_order_number = h.lab_order_number
         LEFT JOIN lab_items li ON li.lab_items_code = o.lab_items_code
         LEFT JOIN ipt i ON h.department = 'IPD' AND i.an = h.vn
         JOIN ovst v ON v.vn = CASE WHEN h.department = 'IPD' THEN i.vn ELSE h.vn END
         LEFT JOIN ipt ai ON ai.an = v.an
         LEFT JOIN iptadm a ON a.an = ai.an
         LEFT JOIN ward w ON w.ward = ai.ward
         LEFT JOIN er_regist e ON e.vn = v.vn
         LEFT JOIN kskdepartment k ON k.depcode = v.main_dep
         LEFT JOIN patient p ON p.hn = v.hn
         WHERE h.order_date >= CURDATE() - INTERVAL 2 DAY AND o.lab_items_code IN (?)
           AND h.confirm_report = 'Y' AND o.confirm = 'Y'
           AND TIMESTAMP(h.report_date, h.report_time) >= NOW() - INTERVAL ? HOUR
           AND (h.department = 'OPD' OR (h.department = 'IPD' AND DATEDIFF(h.order_date, i.regdate) BETWEEN 0 AND 1))
         ORDER BY h.order_date, h.order_time, h.lab_order_number`, [TROP_CODES, hours]);
    const refs = await tropRefs();
    const out: TropResult[] = [];
    for (const r of rows) {
        const value_num = numOf(r.lab_order_result);
        const { ref_upper, flag } = tropFlag(refs, r.lab_items_code, s(r.sex), r.lab_order_result);
        if (value_num === null || ref_upper === null || (flag !== 'high' && flag !== 'very_high')) continue;
        /* ครั้งก่อนหน้าในรอบการเจ็บป่วยเดียวกัน (ตั้งแต่วันที่มา) ใช้บอกว่าขึ้นหรือลง */
        const [before] = await his.query<RowDataPacket[]>(
            `SELECT o.lab_order_result, DATE_FORMAT(h.order_date, '%Y-%m-%d') AS od, TIME_FORMAT(h.order_time, '%H:%i') AS ot
             FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
             WHERE h.hn = ? AND o.lab_items_code = ? AND o.confirm = 'Y' AND h.order_date BETWEEN ? AND ?
               AND TIMESTAMP(h.order_date, h.order_time) < TIMESTAMP(?, ?)
             ORDER BY h.order_date DESC, h.order_time DESC LIMIT 1`,
            [r.hn, r.lab_items_code, r.vstdate, r.od, r.od, r.ot ?? '00:00']);
        const pv = before[0] ? numOf(before[0].lab_order_result) : null;
        out.push({
            masked_name: maskName(r.pname, r.fname), hn: String(r.hn),
            vn: String(r.vn), lab_order_number: String(r.lab_order_number), lab_items_code: Number(r.lab_items_code),
            value: String(r.lab_order_result).trim(), value_num, ref_upper, flag, unit: s(r.lab_items_unit),
            order_at: dt(r.od, r.ot), report_at: dt(r.pd, r.pt)!, arrive_at: s(r.er_at) ?? dt(r.vstdate, r.vsttime),
            sex: sexOf(s(r.sex)), age_y: ageAt(s(r.birthday), String(r.vstdate)), entry_point: r.er_at ? 'ER' : 'OPD',
            location: String(r.ward_name ?? '').trim() || (r.er_at ? 'ห้องฉุกเฉิน (ER)' : String(r.clinic ?? '').trim() || 'ผู้ป่วยนอก'),
            bed: r.ward_name ? String(r.bedno ?? '').trim() || null : null,
            prev: pv === null ? null : { value: String(before[0].lab_order_result).trim(), value_num: pv, order_at: dt(before[0].od, before[0].ot) },
        });
    }
    return out;
};

/* ---------- ข้อมูลทั้งเคส ---------- */

const addDays = (d: string, n: number) => {
    const x = new Date(`${d}T00:00:00`);
    x.setDate(x.getDate() + n);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
const daysDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00`) - Date.parse(`${a}T00:00:00`)) / 864e5);
const minutesDiff = (a: string | null, b: string | null) =>
    a && b ? Math.round((Date.parse(b.replace(' ', 'T')) - Date.parse(a.replace(' ', 'T'))) / 60000) : null;

export const caseSnapshot = async (c: { hn: string; vn: string; an: string | null; visit_date: string }) => {
    const [vr] = await his.query<RowDataPacket[]>(
        `SELECT o.an, TIME_FORMAT(o.vsttime, '%H:%i') AS vsttime, k.department AS clinic, pt.name AS pttype_name,
                CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS name, p.sex,
                DATE_FORMAT(p.birthday, '%Y-%m-%d') AS birthday,
                DATE_FORMAT(e.enter_er_time, '%Y-%m-%d %H:%i') AS er_at,
                s.bps, s.bpd, s.pulse, s.rr, s.o2sat, s.temperature, s.bw, s.cc
         FROM ovst o
         LEFT JOIN patient p ON p.hn = o.hn
         LEFT JOIN pttype pt ON pt.pttype = o.pttype
         LEFT JOIN kskdepartment k ON k.depcode = o.main_dep
         LEFT JOIN er_regist e ON e.vn = o.vn
         LEFT JOIN opdscreen s ON s.vn = o.vn
         WHERE o.vn = ? LIMIT 1`, [c.vn]);
    const v = vr[0] ?? {};
    const an = c.an ?? s(v.an);

    /* การนอนโรงพยาบาล */
    const [ipt] = an ? await his.query<RowDataPacket[]>(
        `SELECT i.an, DATE_FORMAT(i.regdate, '%Y-%m-%d') AS regdate, TIME_FORMAT(i.regtime, '%H:%i') AS regtime,
                DATE_FORMAT(i.dchdate, '%Y-%m-%d') AS dchdate, TIME_FORMAT(i.dchtime, '%H:%i') AS dchtime,
                w.name AS ward_name, ds.name AS dchstts_name, dt.name AS dchtype_name, i.dchtype
         FROM ipt i LEFT JOIN ward w ON w.ward = i.ward
         LEFT JOIN dchstts ds ON ds.dchstts = i.dchstts LEFT JOIN dchtype dt ON dt.dchtype = i.dchtype
         WHERE i.an = ? LIMIT 1`, [an]) : [[] as RowDataPacket[]];
    const adm = ipt[0] ? {
        an: String(ipt[0].an), admit_at: dt(ipt[0].regdate, ipt[0].regtime), ward: clean(ipt[0].ward_name),
        discharge_at: dt(ipt[0].dchdate, ipt[0].dchtime), dchstts: clean(ipt[0].dchstts_name), dchtype: clean(ipt[0].dchtype_name),
        los_days: ipt[0].dchdate ? Math.max(daysDiff(String(ipt[0].regdate), String(ipt[0].dchdate)), 0) : null,
    } : null;
    const endDate = adm?.discharge_at?.slice(0, 10) ?? (adm ? addDays(c.visit_date, 30) : c.visit_date);
    const labEnd = adm?.discharge_at?.slice(0, 10) ?? addDays(c.visit_date, adm ? 14 : 1);

    /* Troponin ทุกครั้งตั้งแต่วันมาจนจำหน่าย */
    const [tr] = await his.query<RowDataPacket[]>(
        `SELECT h.lab_order_number, o.lab_items_code, i.lab_items_name, i.lab_items_unit, o.lab_order_result,
                DATE_FORMAT(h.order_date, '%Y-%m-%d') AS od, TIME_FORMAT(h.order_time, '%H:%i') AS ot,
                DATE_FORMAT(h.receive_date, '%Y-%m-%d') AS rd, TIME_FORMAT(h.receive_time, '%H:%i') AS rt,
                DATE_FORMAT(h.report_date, '%Y-%m-%d') AS pd, TIME_FORMAT(h.report_time, '%H:%i') AS pt
         FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
         LEFT JOIN lab_items i ON i.lab_items_code = o.lab_items_code
         WHERE h.hn = ? AND o.lab_items_code IN (?) AND h.order_date BETWEEN ? AND ?
         ORDER BY h.order_date, h.order_time, h.lab_order_number`, [c.hn, TROP_CODES, c.visit_date, labEnd]);
    const first = tr.length ? numOf(tr[0].lab_order_result) : null;
    const firstAt = tr.length ? dt(tr[0].od, tr[0].ot) : null;
    const refs = await tropRefs();
    const troponin = tr.map(r => {
        const val = numOf(r.lab_order_result);
        const orderAt = dt(r.od, r.ot);
        const mins = minutesDiff(firstAt, orderAt);
        return {
            item: clean(r.lab_items_name), unit: clean(r.lab_items_unit), value: resultText(r.lab_order_result), value_num: val,
            order_at: orderAt, receive_at: dt(r.rd, r.rt), report_at: dt(r.pd, r.pt),
            hour: mins === null ? null : Math.round(mins / 6) / 10,
            delta_pct: val !== null && first !== null && first > 0 && r !== tr[0] ? Math.round(((val - first) / first) * 1000) / 10 : null,
            ...tropFlag(refs, r.lab_items_code, s(v.sex), r.lab_order_result),
        };
    });

    /* Creatinine / eGFR ใกล้วันมาที่สุด */
    const renalCodes = [...LAB_CODES.cr, ...LAB_CODES.egfr];
    const [rn] = await his.query<RowDataPacket[]>(
        `SELECT o.lab_items_code, o.lab_order_result, DATE_FORMAT(h.order_date, '%Y-%m-%d') AS od
         FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
         WHERE h.hn = ? AND o.lab_items_code IN (?) AND h.order_date BETWEEN ? AND ?
           AND o.lab_order_result IS NOT NULL AND TRIM(o.lab_order_result) <> ''
         ORDER BY ABS(DATEDIFF(h.order_date, ?)), h.order_date`, [c.hn, renalCodes, addDays(c.visit_date, -30), labEnd, c.visit_date]);
    const pick = (codes: number[]) => {
        const r = rn.find(x => codes.includes(Number(x.lab_items_code)));
        return r ? { value: resultText(r.lab_order_result), date: s(r.od) } : null;
    };

    /* วินิจฉัย */
    const [dxo] = await his.query<RowDataPacket[]>(
        `SELECT d.icd10, d.diagtype, i.name FROM ovstdiag d LEFT JOIN icd101 i ON i.code = d.icd10 WHERE d.vn = ? ORDER BY d.diagtype, d.icd10`, [c.vn]);
    const [dxi] = an ? await his.query<RowDataPacket[]>(
        `SELECT d.icd10, d.diagtype, i.name FROM iptdiag d LEFT JOIN icd101 i ON i.code = d.icd10 WHERE d.an = ? ORDER BY d.diagtype, d.icd10`, [an]) : [[] as RowDataPacket[]];
    const dxMap = (rows: RowDataPacket[]) => rows.map(r => ({ icd10: String(r.icd10), type: s(r.diagtype), name: clean(r.name) }));

    /* ยา */
    const drugs = await trackedDrugs();
    const icodes = [...drugs.keys()];
    const [rx] = icodes.length ? await his.query<RowDataPacket[]>(
        `SELECT icode, vn, an, DATE_FORMAT(rxdate, '%Y-%m-%d') AS rxdate, TIME_FORMAT(rxtime, '%H:%i') AS rxtime, qty
         FROM opitemrece
         WHERE hn = ? AND icode IN (?) AND rxdate BETWEEN ? AND ? AND (vn = ? ${an ? 'OR an = ?' : ''})
         ORDER BY rxdate, rxtime`, an ? [c.hn, icodes, c.visit_date, endDate, c.vn, an] : [c.hn, icodes, c.visit_date, endDate, c.vn]) : [[] as RowDataPacket[]];
    const dischargeDate = adm?.discharge_at?.slice(0, 10) ?? null;
    const medByClass: Record<string, { first_at: string | null; names: string[]; at_discharge: boolean; orders: number }> = {};
    for (const cls of DRUG_CLASSES) medByClass[cls] = { first_at: null, names: [], at_discharge: false, orders: 0 };
    for (const r of rx) {
        const d = drugs.get(String(r.icode));
        if (!d) continue;
        for (const cls of d.classes) {
            const m = medByClass[cls];
            m.orders++;
            if (!m.first_at) m.first_at = dt(r.rxdate, r.rxtime);
            if (!m.names.includes(d.name)) m.names.push(d.name);
            if (adm ? (dischargeDate && String(r.rxdate) >= dischargeDate) : true) m.at_discharge = true;
        }
    }
    for (const m of Object.values(medByClass)) m.names = m.names.map(n => String(clean(n)));

    /* Echo */
    const [ec] = await his.query<RowDataPacket[]>(
        `SELECT DATE_FORMAT(request_date, '%Y-%m-%d') AS rq, TIME_FORMAT(request_time, '%H:%i') AS rqt,
                DATE_FORMAT(examined_date, '%Y-%m-%d') AS ex, DATE_FORMAT(report_date, '%Y-%m-%d') AS rp
         FROM xray_report WHERE hn = ? AND xray_items_code = 539 AND request_date BETWEEN ? AND ?
         ORDER BY request_date LIMIT 5`, [c.hn, addDays(c.visit_date, -1), addDays(c.visit_date, 90)]);
    const echo = ec.map(r => {
        const done = s(r.ex) ?? s(r.rp);
        return { requested_at: dt(r.rq, r.rqt), done_date: done, report_date: s(r.rp), wait_days: done && r.rq ? daysDiff(String(r.rq), done) : null };
    });

    /* Refer ออก (vn ของ OPD หรือ AN ของผู้ป่วยใน) */
    const [rf] = await his.query<RowDataPacket[]>(
        `SELECT DATE_FORMAT(r.refer_date, '%Y-%m-%d') AS rd, TIME_FORMAT(r.refer_time, '%H:%i') AS rt,
                h.name AS hosp_name, c.name AS cause
         FROM referout r
         LEFT JOIN hospcode h ON h.hospcode = COALESCE(NULLIF(r.refer_hospcode, ''), r.hospcode)
         LEFT JOIN rfrcs c ON c.rfrcs = r.rfrcs
         WHERE r.vn IN (?) ORDER BY r.refer_date, r.refer_time`, [an ? [c.vn, an] : [c.vn]]);
    const refers = rf.map(r => ({ refer_at: dt(r.rd, r.rt), hospital: clean(r.hosp_name), cause: clean(r.cause) }));

    /* นัดหมายหลังวันมา */
    const [ap] = await his.query<RowDataPacket[]>(
        `SELECT DATE_FORMAT(a.nextdate, '%Y-%m-%d') AS nd, TIME_FORMAT(a.nexttime, '%H:%i') AS nt, cl.name AS clinic, a.app_cause
         FROM oapp a LEFT JOIN clinic cl ON cl.clinic = a.clinic
         WHERE a.hn = ? AND a.vstdate >= ? AND a.nextdate >= ?
         ORDER BY a.nextdate LIMIT 10`, [c.hn, c.visit_date, c.visit_date]);
    const appointments = ap.map(r => ({ date: s(r.nd), time: s(r.nt), clinic: clean(r.clinic), cause: clean(r.app_cause) }));

    /* ติดตาม 30 วันหลังจำหน่าย (หรือหลังวันมา ถ้าไม่ได้นอน) */
    const base = dischargeDate ?? c.visit_date;
    const fuEnd = addDays(base, 30);
    const [fv] = await his.query<RowDataPacket[]>(
        `SELECT o.vn, DATE_FORMAT(o.vstdate, '%Y-%m-%d') AS vd, k.department AS clinic,
                EXISTS (SELECT 1 FROM er_regist e WHERE e.vn = o.vn) AS is_er,
                (SELECT GROUP_CONCAT(DISTINCT d.icd10) FROM ovstdiag d WHERE d.vn = o.vn) AS codes,
                EXISTS (SELECT 1 FROM oapp a WHERE a.hn = o.hn AND a.nextdate = o.vstdate) AS appointed
         FROM ovst o LEFT JOIN kskdepartment k ON k.depcode = o.main_dep
         WHERE o.hn = ? AND o.vstdate > ? AND o.vstdate <= ? AND o.vn <> ?
         ORDER BY o.vstdate`, [c.hn, base, fuEnd, c.vn]);
    const [ra] = await his.query<RowDataPacket[]>(
        `SELECT i.an, DATE_FORMAT(i.regdate, '%Y-%m-%d') AS rd, w.name AS ward_name,
                (SELECT GROUP_CONCAT(DISTINCT d.icd10) FROM iptdiag d WHERE d.an = i.an) AS codes
         FROM ipt i LEFT JOIN ward w ON w.ward = i.ward
         WHERE i.hn = ? AND i.regdate > ? AND i.regdate <= ? ${an ? 'AND i.an <> ?' : ''}
         ORDER BY i.regdate`, an ? [c.hn, base, fuEnd, an] : [c.hn, base, fuEnd]);
    const [de] = await his.query<RowDataPacket[]>(
        `SELECT DATE_FORMAT(death_date, '%Y-%m-%d') AS dd, death_diag_1 FROM death WHERE hn = ? LIMIT 1`, [c.hn]);
    const codesOf = (v: unknown) => String(v ?? '').split(',').filter(Boolean);
    const followUp = {
        window: { from: addDays(base, 1), to: fuEnd, complete: fuEnd < new Date().toISOString().slice(0, 10) },
        visits: fv.map(r => ({ date: s(r.vd), clinic: clean(r.clinic), er: Number(r.is_er) === 1, appointed: Number(r.appointed) === 1, icd10: codesOf(r.codes) })),
        readmits: ra.map(r => ({ date: s(r.rd), ward: clean(r.ward_name), icd10: codesOf(r.codes) })),
        death: de[0] ? { date: s(de[0].dd), icd10: s(de[0].death_diag_1), within_30d: !!de[0].dd && String(de[0].dd) <= fuEnd } : null,
    };

    return {
        patient: { name: String(clean(v.name) ?? '').trim(), sex: sexOf(v.sex), age_y: ageAt(s(v.birthday), c.visit_date), pttype: clean(v.pttype_name) },
        visit: { an, clinic: clean(v.clinic), arrive_at: s(v.er_at) ?? dt(c.visit_date, v.vsttime), er: !!v.er_at },
        vitals: {
            bps: v.bps ?? null, bpd: v.bpd ?? null, pulse: v.pulse ?? null, rr: v.rr ?? null, o2sat: v.o2sat ?? null,
            temperature: v.temperature ?? null, weight: v.bw ?? null, cc: clean(v.cc),
        },
        renal: { creatinine: pick(LAB_CODES.cr), egfr: pick(LAB_CODES.egfr) },
        troponin,
        diagnoses: { opd: dxMap(dxo), ipd: dxMap(dxi) },
        meds: medByClass,
        echo,
        admission: adm,
        refers,
        appointments,
        follow_up: followUp,
    };
};

export type CaseSnapshot = Awaited<ReturnType<typeof caseSnapshot>>;
export { minutesDiff, daysDiff };

/** ข้อมูลประกอบการ์ดแจ้งเตือน (เรียกเฉพาะตอนจะส่ง) — ไม่คืนชื่อ HN AN และอาการสำคัญ (CC เป็นข้อความอิสระ อาจมีชื่อคนปน) */
export const alertExtras = async (vn: string) => {
    const v = await visitForCase(vn);
    if (!v) return null;
    const c = await caseSnapshot({ hn: v.hn, vn: v.vn, an: v.an, visit_date: v.visit_date });
    return {
        vitals: { bps: c.vitals.bps, bpd: c.vitals.bpd, pulse: c.vitals.pulse, rr: c.vitals.rr, o2sat: c.vitals.o2sat },
        troponin: c.troponin.filter(t => t.value_num !== null && t.order_at)
            .map(t => ({ value: String(t.value), value_num: Number(t.value_num), order_at: String(t.order_at) })),
        /* เฉพาะหมวด I (ระบบไหลเวียนเลือด) กับ R (อาการ) — ovstdiag มีรหัสหัตถการ ICD-9 ปน และโรคอื่นไม่ควรออกไปในกลุ่ม LINE */
        icd10: [...new Set([...c.diagnoses.opd, ...c.diagnoses.ipd].map(d => d.icd10))].filter(x => /^[IR]\d/.test(x)),
        meds: Object.fromEntries(DRUG_CLASSES.map(k => [k, c.meds[k].first_at])) as Record<DrugClass, string | null>,
        egfr: c.renal.egfr,
    };
};
export type AlertExtras = NonNullable<Awaited<ReturnType<typeof alertExtras>>>;

/* ---------- Dashboard: เวลาจาก HIS ของหลายเคสพร้อมกัน ---------- */

export interface CaseHisTimes {
    an: string | null;
    /** Troponin 2 ครั้งแรก (วันที่มาและวันถัดไป) */
    trop: { order_at: string | null; report_at: string | null }[];
    trop_count: number;
    /** เวลาสั่งยาครั้งแรกของแต่ละกลุ่มใน visit/admit นี้ */
    meds: Partial<Record<DrugClass, string>>;
    discharge_at: string | null;
}

/**
 * ดึงเวลาจาก HIS ของทุกเคสในช่วงที่เลือกด้วย query ชุดเดียว (ไม่วนทีละเคส)
 * Troponin: ผูกกับเคสด้วย HN + วันที่สั่งอยู่ในวันที่มาหรือวันถัดไป · ยา: ผูกด้วย VN หรือ AN ของเคส
 */
export const analyticsHis = async (cases: { case_id: number; hn: string; vn: string; an: string | null; visit_date: string }[]) => {
    const out = new Map<number, CaseHisTimes>();
    if (!cases.length) return out;
    const hns = [...new Set(cases.map(c => c.hn))];
    const vns = cases.map(c => c.vn);
    const dates = cases.map(c => c.visit_date).sort();
    const from = dates[0], to = dates[dates.length - 1];

    const [ov] = await his.query<RowDataPacket[]>(`SELECT vn, an FROM ovst WHERE vn IN (?)`, [vns]);
    const anOfVn = new Map(ov.map(r => [String(r.vn), s(r.an)]));
    const anOf = (c: { vn: string; an: string | null }) => c.an ?? anOfVn.get(c.vn) ?? null;
    const ans = [...new Set(cases.map(anOf).filter((x): x is string => !!x))];

    const drugs = await trackedDrugs();
    const icodes = [...drugs.keys()];
    const [[tr], [ip], [rx]] = await Promise.all([
        his.query<RowDataPacket[]>(
            `SELECT DISTINCT h.lab_order_number, h.hn, DATE_FORMAT(h.order_date, '%Y-%m-%d') AS od, TIME_FORMAT(h.order_time, '%H:%i') AS ot,
                    DATE_FORMAT(h.report_date, '%Y-%m-%d') AS pd, TIME_FORMAT(h.report_time, '%H:%i') AS pt
             FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
             WHERE h.hn IN (?) AND o.lab_items_code IN (?) AND h.order_date BETWEEN ? AND ?
               AND o.lab_order_result IS NOT NULL AND TRIM(o.lab_order_result) <> ''
             ORDER BY h.order_date, h.order_time, h.lab_order_number`, [hns, TROP_CODES, from, addDays(to, 1)]),
        ans.length ? his.query<RowDataPacket[]>(
            `SELECT an, DATE_FORMAT(dchdate, '%Y-%m-%d') AS dd, TIME_FORMAT(dchtime, '%H:%i') AS dt FROM ipt WHERE an IN (?)`, [ans])
            : Promise.resolve([[] as RowDataPacket[]] as const),
        icodes.length ? his.query<RowDataPacket[]>(
            `SELECT hn, vn, an, icode, DATE_FORMAT(rxdate, '%Y-%m-%d') AS rd, TIME_FORMAT(rxtime, '%H:%i') AS rt
             FROM opitemrece
             WHERE hn IN (?) AND icode IN (?) AND rxdate BETWEEN ? AND ?
             ORDER BY rxdate, rxtime`, [hns, icodes, from, addDays(to, 60)])
            : Promise.resolve([[] as RowDataPacket[]] as const),
    ]);
    const dchBy = new Map(ip.map(r => [String(r.an), dt(r.dd, r.dt)]));

    for (const c of cases) {
        const an = anOf(c);
        const last = addDays(c.visit_date, 1);
        const mine = tr.filter(r => String(r.hn) === c.hn && String(r.od) >= c.visit_date && String(r.od) <= last);
        const meds: Partial<Record<DrugClass, string>> = {};
        for (const r of rx) {
            if (String(r.hn) !== c.hn) continue;
            if (!(String(r.vn ?? '') === c.vn || (an && String(r.an ?? '') === an))) continue;
            const at = dt(r.rd, r.rt);
            for (const k of drugs.get(String(r.icode))?.classes ?? []) if (at && !meds[k]) meds[k] = at;
        }
        out.set(c.case_id, {
            an,
            trop: mine.slice(0, 2).map(r => ({ order_at: dt(r.od, r.ot), report_at: dt(r.pd, r.pt) })),
            trop_count: mine.length,
            meds,
            discharge_at: an ? dchBy.get(an) ?? null : null,
        });
    }
    return out;
};
