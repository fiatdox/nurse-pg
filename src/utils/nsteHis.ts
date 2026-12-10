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
    trop_first: { value: string | null; order_at: string | null } | null;
    icd10: string[]; trigger: 'troponin' | 'icd';
}

/** visit ของวันที่เลือกที่สั่ง Troponin จาก OPD/ER หรือได้รหัส R07.4 / I20.0 / I21.4 */
export const candidatesOn = async (date: string): Promise<Candidate[]> => {
    const [trop] = await his.query<RowDataPacket[]>(
        `SELECT h.vn, MIN(CONCAT(DATE_FORMAT(h.order_date, '%Y-%m-%d'), ' ', TIME_FORMAT(h.order_time, '%H:%i'))) AS order_at,
                SUBSTRING_INDEX(GROUP_CONCAT(o.lab_order_result ORDER BY h.order_date, h.order_time), ',', 1) AS first_value
         FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
         WHERE h.order_date = ? AND h.department = 'OPD' AND o.lab_items_code IN (?)
         GROUP BY h.vn`, [date, TROP_CODES]);
    /*
      ผู้ป่วยที่รับไว้แล้วค่อยสั่ง Troponin (lab_head.vn = AN, department = IPD) — ส่วนใหญ่มาทาง ER
      นับเฉพาะที่สั่งภายใน 1 วันหลังรับไว้ (ตัดผู้ป่วยในที่ตรวจด้วยเหตุอื่นระหว่างนอน) แล้วผูกกลับไปที่ visit ต้นทาง (ipt.vn)
    */
    const [tropIpd] = await his.query<RowDataPacket[]>(
        `SELECT i.vn, MIN(CONCAT(DATE_FORMAT(h.order_date, '%Y-%m-%d'), ' ', TIME_FORMAT(h.order_time, '%H:%i'))) AS order_at,
                SUBSTRING_INDEX(GROUP_CONCAT(o.lab_order_result ORDER BY h.order_date, h.order_time), ',', 1) AS first_value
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
    return visits.map(v => {
        const vn = String(v.vn), t = tropBy.get(vn), codes = dxBy.get(vn) ?? [];
        return {
            vn, hn: String(v.hn), an: s(v.an), name: String(clean(v.name) ?? '').trim(), sex: sexOf(v.sex),
            age_y: ageAt(s(v.birthday), String(v.vstdate)), visit_date: String(v.vstdate),
            arrive_at: s(v.er_at) ?? dt(v.vstdate, v.vsttime), entry_point: v.er_at ? 'ER' : 'OPD', clinic: clean(v.clinic),
            trop_first: t ? { value: clean(t.first_value), order_at: s(t.order_at) } : null,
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
                EXISTS (SELECT 1 FROM lab_head h JOIN lab_order lo ON lo.lab_order_number = h.lab_order_number
                        WHERE h.vn = o.vn AND lo.lab_items_code IN (?)) AS has_trop
         FROM ovst o LEFT JOIN er_regist e ON e.vn = o.vn
         WHERE o.vn = ? LIMIT 1`, [TARGET_ICD, TROP_CODES, vn]);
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
        `SELECT h.lab_order_number, i.lab_items_name, i.lab_items_unit, o.lab_order_result,
                DATE_FORMAT(h.order_date, '%Y-%m-%d') AS od, TIME_FORMAT(h.order_time, '%H:%i') AS ot,
                DATE_FORMAT(h.receive_date, '%Y-%m-%d') AS rd, TIME_FORMAT(h.receive_time, '%H:%i') AS rt,
                DATE_FORMAT(h.report_date, '%Y-%m-%d') AS pd, TIME_FORMAT(h.report_time, '%H:%i') AS pt
         FROM lab_head h JOIN lab_order o ON o.lab_order_number = h.lab_order_number
         LEFT JOIN lab_items i ON i.lab_items_code = o.lab_items_code
         WHERE h.hn = ? AND o.lab_items_code IN (?) AND h.order_date BETWEEN ? AND ?
         ORDER BY h.order_date, h.order_time, h.lab_order_number`, [c.hn, TROP_CODES, c.visit_date, labEnd]);
    const first = tr.length ? numOf(tr[0].lab_order_result) : null;
    const firstAt = tr.length ? dt(tr[0].od, tr[0].ot) : null;
    const troponin = tr.map(r => {
        const val = numOf(r.lab_order_result);
        const orderAt = dt(r.od, r.ot);
        const mins = minutesDiff(firstAt, orderAt);
        return {
            item: clean(r.lab_items_name), unit: clean(r.lab_items_unit), value: clean(r.lab_order_result), value_num: val,
            order_at: orderAt, receive_at: dt(r.rd, r.rt), report_at: dt(r.pd, r.pt),
            hour: mins === null ? null : Math.round(mins / 6) / 10,
            delta_pct: val !== null && first !== null && first > 0 && r !== tr[0] ? Math.round(((val - first) / first) * 1000) / 10 : null,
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
        return r ? { value: clean(r.lab_order_result), date: s(r.od) } : null;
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
