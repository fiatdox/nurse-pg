import { Context } from 'elysia';
import { RowDataPacket } from 'mysql2';
import { his } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { groupOf } from './icAnalyticsController';

/*
  ข้อมูลสำหรับวิเคราะห์ความเสี่ยงได้รับเชื้อดื้อยารายเตียง/รายห้องของหอหนึ่ง (GET /api/v1/ic/bed-risk)

  ทำที่นี่เฉพาะส่วนที่ต้องใช้ HIS: สร้างไทม์ไลน์ว่าผู้ป่วยแต่ละคนอยู่เตียงไหนวันไหน + สถานะเชื้อดื้อยา
  การคำนวณอัตรา/การเปรียบเทียบทำที่หน้าจอ (bedRisk.ts) เพราะต้องใช้ผังห้องชุดเดียวกับผัง 3D

  ไม่มี HN / AN / ชื่อผู้ป่วยออกจากเซิร์ฟเวอร์ — ผู้ป่วยแต่ละครั้งที่นอนเป็นเลขลำดับ (id) ในคำตอบนี้เท่านั้น

  นิยาม (ตาม NHSN MDRO LabID ปรับให้ใช้กับข้อมูลที่มี)
  - วันนอนที่ 1 = วันรับเข้า · นับวันปฏิทินที่อยู่ในหอ (วันรับและวันจำหน่ายนับด้วย)
  - เตียงของแต่ละวัน = เตียงล่าสุดของวันนั้น (ย้ายหลายครั้งในวันเดียวใช้ครั้งสุดท้าย)
  - KNOWN = เคยมีผลเชื้อดื้อยาภายใน 365 วันก่อนรับเข้า → มีเชื้อตลอดการนอนครั้งนี้
  - POA   = ผลแรกของการนอนครั้งนี้เก็บวันนอนที่ 1–3 → ถือว่ามีเชื้อตั้งแต่รับเข้า
  - HO    = ผลแรกเก็บตั้งแต่วันนอนที่ 4 → ได้รับเชื้อในโรงพยาบาล (เหตุการณ์ที่นับเป็นตัวตั้ง)
            ระบุเตียงตาม transfer rule: เก็บสิ่งส่งตรวจวันที่ย้ายเตียงหรือวันถัดไป → นับเป็นของเตียงก่อนย้าย
  - วันเก็บสิ่งส่งตรวจ = วันสั่งตรวจ (lab_head.order_date) ไม่มีใช้วันยืนยันผล
  ข้อจำกัด: ไม่มีข้อมูลเพาะเชื้อคัดกรองทุกราย ผู้ป่วยที่ไม่ได้ส่งเพาะเชื้อจะดูเหมือนไม่มีเชื้อ
*/

const DAY = 86_400_000;
const HO_DAY = 4;
const KNOWN_LOOKBACK_DAYS = 365;
/** ทะเบียนนอนที่ไม่มีวันจำหน่ายและรับเข้านานกว่านี้ ถือเป็นข้อมูลค้าง */
const STALE_OPEN_DAYS = 180;
const CHUNK = 400;
const MONTHS = [6, 12, 24, 36];
const CACHE_TTL_MS = 10 * 60_000;

const dayNum = (ymd: string) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY);
};
const ymdOf = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);

const chunks = <T>(list: T[], n = CHUNK) => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
};
const inList = (n: number) => Array(n).fill('?').join(',');

interface Loc { ward: string; bed: string }

export interface BedRiskPatient {
  id: number;
  /** ช่วงที่อยู่ในหอนี้: [เตียง, วันเริ่ม, วันสุดท้าย] (วัน = ลำดับจากวันแรกของช่วงวิเคราะห์ ปิดทั้งสองด้าน) เตียงว่าง = ไม่ระบุเตียง */
  segs: [string, number, number][];
  status: 'NEG' | 'KNOWN' | 'POA' | 'HO';
  /** วันที่เริ่มมีเชื้อ (ลำดับวัน อาจติดลบ = ก่อนช่วงวิเคราะห์) · NEG = null */
  posDay: number | null;
  groups: string[];
}

export interface BedRiskEvent {
  id: number;
  day: number;
  /** เตียงที่นับว่าได้รับเชื้อ (ตาม transfer rule) · '' = อยู่หอนี้แต่ไม่ระบุเตียง */
  bed: string;
  group: string;
  resistance: string;
  organism: string;
  specimen: string;
  hospDay: number;
}

const build = async (ward: string, months: number) => {
  const [[{ today }]] = await his.query<RowDataPacket[]>(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today`);
  const toDay = dayNum(String(today));
  const fromYmd = (() => { const d = new Date(toDay * DAY); d.setUTCMonth(d.getUTCMonth() - months); return d.toISOString().slice(0, 10); })();
  const fromDay = dayNum(fromYmd);
  const toYmd = ymdOf(toDay);

  /* 1) การนอนที่เกี่ยวกับหอนี้: ทะเบียนที่อยู่หอนี้ + ย้ายเข้า/ออกหอนี้ในช่วง */
  const [a1] = await his.execute<RowDataPacket[]>(
    `SELECT an FROM ipt WHERE ward = ? AND regdate <= ? AND regdate >= DATE_SUB(?, INTERVAL 365 DAY)
       AND (dchdate IS NULL OR dchdate >= ?)`,
    [ward, toYmd, fromYmd, fromYmd]);
  const [a2] = await his.execute<RowDataPacket[]>(
    `SELECT DISTINCT an FROM iptbedmove WHERE (oward = ? OR nward = ?) AND movedate BETWEEN ? AND ?`,
    [ward, ward, fromYmd, toYmd]);
  const ans = [...new Set([...a1, ...a2].map(r => String(r.an)))];

  /* 2) รายละเอียดการนอน + ประวัติย้ายเตียงทั้งหมดของ AN เหล่านี้ (รวมช่วงที่อยู่หออื่น ห่วงโซ่จะได้ไม่ขาด) */
  const adm = new Map<string, { hn: string; reg: number; dch: number | null; ward: string; bed: string }>();
  const moves = new Map<string, { day: number; o: Loc; n: Loc }[]>();
  for (const part of chunks(ans)) {
    const [rows] = await his.execute<RowDataPacket[]>(
      `SELECT i.an, i.hn, DATE_FORMAT(i.regdate, '%Y-%m-%d') reg, DATE_FORMAT(i.dchdate, '%Y-%m-%d') dch, i.ward, x.bedno
       FROM ipt i LEFT JOIN iptadm x ON x.an = i.an WHERE i.an IN (${inList(part.length)})`, part);
    for (const r of rows) {
      if (!r.reg) continue;
      adm.set(String(r.an), {
        hn: String(r.hn ?? ''), reg: dayNum(String(r.reg)), dch: r.dch ? dayNum(String(r.dch)) : null,
        ward: String(r.ward ?? ''), bed: String(r.bedno ?? '').trim().toUpperCase(),
      });
    }
    const [mv] = await his.execute<RowDataPacket[]>(
      `SELECT an, DATE_FORMAT(movedate, '%Y-%m-%d') d, oward, obedno, nward, nbedno
       FROM iptbedmove WHERE an IN (${inList(part.length)}) AND movedate IS NOT NULL
       ORDER BY an, movedate, movetime, iptbedmove_id`, part);
    for (const m of mv) {
      const list = moves.get(String(m.an)) ?? [];
      list.push({
        day: dayNum(String(m.d)),
        o: { ward: String(m.oward ?? ''), bed: String(m.obedno ?? '').trim().toUpperCase() },
        n: { ward: String(m.nward ?? ''), bed: String(m.nbedno ?? '').trim().toUpperCase() },
      });
      moves.set(String(m.an), list);
    }
  }

  /* 3) ผลเพาะเชื้อดื้อยาของผู้ป่วยเหล่านี้ ตั้งแต่ 365 วันก่อนช่วง (ใช้ดูว่าเป็นผู้มีเชื้ออยู่แล้วหรือไม่) */
  const hns = [...new Set([...adm.values()].map(a => a.hn).filter(Boolean))];
  const cultures = new Map<string, { day: number; group: string; resistance: string; organism: string; specimen: string }[]>();
  const lookFrom = ymdOf(fromDay - KNOWN_LOOKBACK_DAYS - 60);
  let cultureRows = 0;
  for (const part of chunks(hns)) {
    const [rows] = await his.execute<RowDataPacket[]>(
      `SELECT a.HN hn, DATE_FORMAT(COALESCE(b.order_date, a.ConfirmDate), '%Y-%m-%d') spec,
              TRIM(SUBSTRING_INDEX(a.ResultValue, '(', 1)) organism,
              TRIM(SUBSTRING_INDEX(SUBSTRING_INDEX(a.ResultValue, '(', -1), ')', 1)) resistance,
              a.Specimen specimen
       FROM t_interface_result_bacteria a
       LEFT JOIN lab_head b ON b.lab_order_number = a.Hospital_LabNumber
       WHERE a.HN IN (${inList(part.length)}) AND a.ResultName LIKE 'or%' AND a.ResultValue LIKE '%(%)%'
         AND a.ConfirmDate >= ? AND a.ConfirmDate <= DATE_ADD(?, INTERVAL 14 DAY)`,
      [...part, lookFrom, toYmd]);
    cultureRows += rows.length;
    for (const r of rows) {
      if (!r.spec) continue;
      const resistance = sanitizeHTML(String(r.resistance ?? '').trim()) ?? '';
      const list = cultures.get(String(r.hn)) ?? [];
      list.push({
        day: dayNum(String(r.spec)), group: groupOf(resistance), resistance,
        organism: sanitizeHTML(String(r.organism ?? '').trim()) || 'ไม่ระบุเชื้อ',
        specimen: sanitizeHTML(String(r.specimen ?? '').trim()) || 'ไม่ระบุ',
      });
      cultures.set(String(r.hn), list);
    }
  }
  for (const list of cultures.values()) list.sort((a, b) => a.day - b.day);

  /* 4) ไทม์ไลน์รายวัน + สถานะเชื้อ */
  const patients: BedRiskPatient[] = [];
  const events: BedRiskEvent[] = [];
  const meta = {
    admissions: 0, missingStartBed: 0, chainBreaks: 0, stale: 0,
    known: 0, poa: 0, ho: 0, hoOtherWard: 0, cultures: cultureRows,
  };
  /* เรียงตามวันรับเข้า แล้วให้เลขลำดับ — ไม่เกี่ยวกับ AN */
  const ordered = [...adm.entries()].sort((a, b) => a[1].reg - b[1].reg);
  let seq = 0;
  for (const [an, a] of ordered) {
    let end = a.dch ?? toDay;
    if (a.dch === null && toDay - a.reg > STALE_OPEN_DAYS) { meta.stale++; continue; }
    end = Math.min(end, toDay);
    if (end < fromDay - 3) continue;

    const ms = moves.get(an) ?? [];
    let cur: Loc = ms.length ? ms[0].o : { ward: a.ward, bed: a.bed };
    if (ms.length && !ms[0].o.bed) meta.missingStartBed++;
    for (let i = 1; i < ms.length; i++) if (ms[i].o.bed && ms[i - 1].n.bed && ms[i].o.bed !== ms[i - 1].n.bed) meta.chainBreaks++;

    /* ตำแหน่ง ณ สิ้นวัน ตั้งแต่วันรับถึงวันจำหน่าย */
    const loc = new Map<number, Loc>();
    let mi = 0;
    for (let d = a.reg; d <= end; d++) {
      while (mi < ms.length && ms[mi].day <= d) { cur = ms[mi].n; mi++; }
      loc.set(d, cur);
    }
    const inWard = [...loc.entries()].filter(([d, l]) => l.ward === ward && d >= fromDay && d <= toDay);
    if (!inWard.length) continue;
    meta.admissions++;
    const id = ++seq;

    const segs: [string, number, number][] = [];
    for (const [d, l] of inWard) {
      const last = segs[segs.length - 1];
      if (last && last[0] === l.bed && last[2] === d - fromDay - 1) last[2] = d - fromDay;
      else segs.push([l.bed, d - fromDay, d - fromDay]);
    }

    const cs = cultures.get(a.hn) ?? [];
    const prior = cs.filter(c => c.day < a.reg && c.day >= a.reg - KNOWN_LOOKBACK_DAYS);
    const during = cs.filter(c => c.day >= a.reg && c.day <= end);
    let status: BedRiskPatient['status'] = 'NEG';
    let posDay: number | null = null;
    if (prior.length) { status = 'KNOWN'; posDay = a.reg - fromDay; meta.known++; }
    else if (during.length) {
      const first = during[0];
      const hospDay = first.day - a.reg + 1;
      if (hospDay < HO_DAY) { status = 'POA'; posDay = a.reg - fromDay; meta.poa++; }
      else {
        status = 'HO';
        posDay = first.day - fromDay;
        /* transfer rule: ย้ายเตียงวันเดียวกับหรือวันก่อนเก็บสิ่งส่งตรวจ → นับเป็นของเตียงก่อนย้าย */
        const L0 = loc.get(first.day), L1 = loc.get(first.day - 1), L2 = loc.get(first.day - 2);
        const same = (x?: Loc, y?: Loc) => !!x && !!y && x.ward === y.ward && x.bed === y.bed;
        const attr = L1 && !same(L1, L0) ? L1 : L2 && L1 && !same(L2, L1) ? L2 : L0;
        if (attr && attr.ward === ward && first.day >= fromDay) {
          meta.ho++;
          events.push({
            id, day: first.day - fromDay, bed: attr.bed, group: first.group, resistance: first.resistance,
            organism: first.organism, specimen: first.specimen, hospDay,
          });
        } else if (first.day >= fromDay) meta.hoOtherWard++;
      }
    }
    const groups = [...new Set([...prior, ...during].map(c => (c.group === 'OTHER' ? c.resistance : c.group)))];
    patients.push({ id, segs, status, posDay, groups });
  }

  /* 5) รายการเตียงจริงของหอจาก HIS (ใช้เติมเตียงที่ไม่มีคนนอนในช่วงนี้) */
  const [inv] = await his.execute<RowDataPacket[]>(
    `SELECT b.bedno, b.roomno, r.name room_name, b.bedname
     FROM bedno b JOIN roomno r ON r.roomno = b.roomno
     WHERE r.ward = ? ORDER BY b.bed_order, b.serialno, b.bedno`, [ward]);
  const beds = inv.map(r => ({
    bedno: String(r.bedno ?? '').trim().toUpperCase(),
    roomno: String(r.roomno ?? '').trim(),
    room: sanitizeHTML(String(r.room_name ?? '').trim()) ?? '',
    name: sanitizeHTML(String(r.bedname ?? '').trim()) ?? '',
  })).filter(b => b.bedno);

  return { ward, months, from: fromYmd, to: toYmd, days: toDay - fromDay + 1, patients, events, beds, meta };
};

const cache = new Map<string, { at: number; promise: ReturnType<typeof build> }>();

export const getBedRisk = async ({ query, set }: Context) => {
  const q = (query ?? {}) as { ward?: string; months?: string };
  const ward = String(q.ward ?? '').trim();
  const months = Number(q.months ?? 24);
  if (!/^[0-9A-Za-z]{1,4}$/.test(ward) || !MONTHS.includes(months)) {
    set.status = 400;
    return { success: false, message: `ต้องระบุ ward (รหัสหอ) และ months เป็น ${MONTHS.join('/')}` };
  }
  const key = `${ward}|${months}`;
  try {
    const hit = cache.get(key);
    let promise = hit && Date.now() - hit.at < CACHE_TTL_MS ? hit.promise : undefined;
    if (!promise) {
      promise = build(ward, months);
      cache.set(key, { at: Date.now(), promise });
      promise.catch(() => cache.delete(key));
    }
    return { success: true, data: await promise };
  } catch (error) {
    console.error('Bed risk error:', error instanceof Error ? error.message : error);
    set.status = 500;
    return { success: false, message: 'Internal Server Error' };
  }
};
