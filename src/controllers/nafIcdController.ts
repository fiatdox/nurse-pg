import type { Context } from 'elysia';
import type { RowDataPacket } from 'mysql2/promise';
import { his, nurse } from '../db';
import { registerBodyOf, bodyColumnsReady } from '../utils/bodyMeasure';
import { fmtLocal } from '../utils/recordIntegrity';
import { NAF_SINGLE, NAF_MULTI, NAF_DISEASES } from '../utils/naf';
import {
    IS_E4, EXPECTED_CODE, codeMatches, dotted, codingStatus,
    type NafLevel, type CodingStatus,
} from '../utils/nafIcd';

/**
 * ติดตามผลการประเมิน NAF และตรวจความครบถ้วนของการลงรหัส ICD-10 (E40–E46)
 *
 * Workflow: รับผู้ป่วย → น้ำหนัก/ส่วนสูง → ประเมิน NAF (SAPA⁷) → จำหน่าย → ลงรหัสใน HIS
 * ระบบเทียบระดับ NAF ที่รุนแรงที่สุดของ admit กับรหัสใน iptdiag ของ HIS ให้เห็นว่ารหัสตกหล่นมากน้อยแค่ไหน
 * ไม่บันทึกอะไร อ่านอย่างเดียวทั้งสองฐาน
 *
 * กลุ่มที่แสดง = ผู้ป่วยที่มี NAF อย่างน้อย 1 ครั้ง
 *   basis naf = ประเมินครั้งแรกในช่วงวันที่ · basis dch = จำหน่าย (ipt.dchdate ใน HIS) ในช่วงวันที่
 * อ่าน HIS อย่างเดียว · HIS ไม่ตอบ = สถานะ his_unknown แต่รายชื่อและผล NAF ยังแสดง
 */

const MAX_DAYS = 366;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** จำหน่ายแล้วยังไม่มีรหัสเกินกี่วัน (ไม่ใช่แค่ยังลงไม่ทัน) */
export const STALE_DAYS = 3;
const DAY = 86_400_000;
const LEVEL_RANK: Record<NafLevel, number> = { A: 0, B: 1, C: 2 };

type SetT = Context['set'];
const fail = (set: SetT, status: number, message: string) => { set.status = status; return { success: false, message }; };
const isMissingTable = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code));

const ymd = (v: unknown): string | null => {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date) return fmtLocal(v)?.slice(0, 10) ?? null;
    const s = String(v).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && s !== '0000-00-00' ? s : null;
};
const hms = (v: unknown) => (v ? String(v).slice(0, 8) : '00:00:00');

interface HisAdmit { an: string; hn: string | null; regdate: string | null; dch_at: string | null; ward_name: string | null; dchstts: string | null }
interface HisDx { an: string; icd10: string; diagtype: string | null; entry_at: string | null }

/** ข้อมูล admit และรหัส E40–E46 จาก HIS ทีละ 500 AN · ล้ม = null */
const loadHis = async (ans: string[]) => {
    const admits = new Map<string, HisAdmit>();
    const dx = new Map<string, HisDx[]>();
    try {
        for (let i = 0; i < ans.length; i += 500) {
            const part = ans.slice(i, i + 500);
            const [a] = await his.query<RowDataPacket[]>(
                `SELECT i.an, i.hn, i.regdate, i.dchdate, i.dchtime, i.dchstts, w.name AS ward_name
                 FROM ipt i LEFT JOIN ward w ON w.ward = i.ward
                 WHERE i.an IN (?)`, [part]);
            for (const r of a) {
                const d = ymd(r.dchdate);
                admits.set(String(r.an), {
                    an: String(r.an), hn: r.hn ?? null, regdate: ymd(r.regdate),
                    dch_at: d ? `${d} ${hms(r.dchtime)}` : null, ward_name: r.ward_name ?? null, dchstts: r.dchstts ?? null,
                });
            }
            const [d] = await his.query<RowDataPacket[]>(
                `SELECT an, UPPER(icd10) AS icd10, diagtype, entry_datetime
                 FROM iptdiag
                 WHERE an IN (?) AND icd10 >= 'E40' AND icd10 < 'E47'
                 ORDER BY entry_datetime`, [part]);
            for (const r of d) {
                const list = dx.get(String(r.an)) ?? [];
                list.push({ an: String(r.an), icd10: String(r.icd10), diagtype: r.diagtype ?? null, entry_at: r.entry_datetime ? fmtLocal(r.entry_datetime) : null });
                dx.set(String(r.an), list);
            }
        }
        return { admits, dx };
    } catch (e) {
        console.error('NAF ICD tracking HIS error:', e);
        return null;
    }
};

const daysBetween = (from: string, to: Date) => Math.floor((to.getTime() - new Date(from.replace(' ', 'T')).getTime()) / DAY);

export const getNafIcdTracking = async ({ body, set }: Context) => {
    const b = (body ?? {}) as { date_from?: string; date_to?: string; basis?: string; wards?: string[] };
    const wardSet = new Set((Array.isArray(b.wards) ? b.wards : []).map(w => String(w).trim()).filter(Boolean).slice(0, 100));
    const from = String(b.date_from ?? ''), to = String(b.date_to ?? '');
    const basis = b.basis === 'dch' ? 'dch' : 'naf';
    if (!ISO.test(from) || !ISO.test(to)) return fail(set, 400, 'รูปแบบวันที่ต้องเป็น YYYY-MM-DD');
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY;
    if (!Number.isFinite(span) || span < 0) return fail(set, 400, 'วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด');
    if (span >= MAX_DAYS) return fail(set, 400, `เลือกช่วงได้ไม่เกิน ${MAX_DAYS} วัน`);

    try {
        /* จำหน่ายในช่วง: คนที่ประเมินก่อนหน้าได้ถึง 180 วัน แล้วค่อยกรองด้วยวันจำหน่ายใน HIS */
        const lookFrom = basis === 'dch' ? nurse`${from}::date - 180` : nurse`${from}::date`;
        /*
          ครั้งแรกอยู่ในช่วง ⇒ AN นั้นมีการประเมินในช่วงแน่นอน จึงคัด AN จากช่วงก่อน (ใช้ index ตามเวลา)
          แล้วค่อยหาครั้งแรกจากทุกครั้งของ AN เหล่านั้น — ไม่ต้องอ่านทั้งตารางเมื่อข้อมูลสะสมหลายปี
          (is_deleted เป็น NOT NULL จึงเขียน NOT is_deleted ให้ตรงกับเงื่อนไขของ partial index)
        */
        const rows = await nurse`
            WITH cand AS (
                SELECT DISTINCT an FROM nutrition_naf_assessments
                WHERE NOT is_deleted AND assess_datetime >= ${lookFrom} AND assess_datetime < ${to}::date + 1
            ),
            n AS (
                SELECT an, hn, ward_code, ward_name, round, assess_datetime, total_score, naf_level,
                       min(assess_datetime) OVER (PARTITION BY an) AS first_at
                FROM nutrition_naf_assessments
                WHERE NOT is_deleted AND an IN (SELECT an FROM cand)
            )
            SELECT n.*, p.patient_name
            FROM n
            LEFT JOIN LATERAL (
                SELECT patient_name FROM admission_list a WHERE a.an = n.an ORDER BY a.reg_datetime DESC NULLS LAST LIMIT 1
            ) p ON true
            WHERE n.first_at >= ${lookFrom} AND n.first_at < ${to}::date + 1
            ORDER BY n.an, n.round`;

        type P = {
            an: string; hn: string | null; name: string | null; ward_code: string | null; ward_name: string | null;
            rounds: { round: number; at: string | null; score: number; level: NafLevel }[]; first_at: string | null;
        };
        const byAn = new Map<string, P>();
        for (const r of rows) {
            const p = byAn.get(r.an) ?? {
                an: String(r.an), hn: r.hn ?? null, name: r.patient_name ?? null, ward_code: null, ward_name: null,
                rounds: [], first_at: fmtLocal(r.first_at),
            } as P;
            p.ward_code = r.ward_code ?? p.ward_code;   // หอของครั้งล่าสุด
            p.ward_name = r.ward_name ?? p.ward_name;
            p.rounds.push({ round: Number(r.round), at: fmtLocal(r.assess_datetime), score: Number(r.total_score), level: r.naf_level as NafLevel });
            byAn.set(p.an, p);
        }
        const ans = [...byAn.keys()];
        const hisData = await loadHis(ans);
        /* มีน้ำหนัก/ส่วนสูงตอนรับเข้า (หน้าลงทะเบียน) — ขั้นแรกของ workflow */
        const withBody = new Set<string>(ans.length && await bodyColumnsReady()
            ? (await nurse`SELECT DISTINCT an FROM admission_list WHERE an IN ${nurse(ans)} AND (weight_kg IS NOT NULL OR height_cm IS NOT NULL)`).map(r => String(r.an))
            : []);
        const now = new Date();

        const patients = [...byAn.values()].flatMap(p => {
            const h = hisData?.admits.get(p.an) ?? null;
            /* หอ = หอของ NAF ครั้งล่าสุด */
            if (wardSet.size && !(p.ward_code && wardSet.has(p.ward_code))) return [];
            if (basis === 'dch') {
                const d = h?.dch_at?.slice(0, 10);
                if (!d || d < from || d > to) return [];
            }
            const worst = p.rounds.reduce<NafLevel>((w, r) => (LEVEL_RANK[r.level] > LEVEL_RANK[w] ? r.level : w), 'A');
            const dxs = hisData ? (hisData.dx.get(p.an) ?? []) : null;
            const codes = dxs ? [...new Set(dxs.map(d => d.icd10))] : null;
            const discharged = !!h?.dch_at;
            const status = codingStatus({ worst, codes, discharged });
            const firstCode = dxs?.find(d => codeMatches(worst, d.icd10)) ?? dxs?.[0] ?? null;
            return [{
                an: p.an, hn: p.hn ?? h?.hn ?? null, name: p.name, ward_code: p.ward_code, ward_name: p.ward_name ?? h?.ward_name ?? null,
                rounds: p.rounds, first_at: p.first_at, worst, has_body: withBody.has(p.an),
                expected: EXPECTED_CODE[worst],
                codes: codes?.map(dotted) ?? null,
                coded_at: firstCode?.entry_at ?? null,
                regdate: h?.regdate ?? null, dch_at: h?.dch_at ?? null,
                days_since_dch: h?.dch_at ? daysBetween(h.dch_at, now) : null,
                coding_days: h?.dch_at && firstCode?.entry_at ? Math.max(0, daysBetween(h.dch_at, new Date(firstCode.entry_at.replace(' ', 'T')))) : null,
                status,
            }];
        });

        /*
          ตัวชี้วัดผลงาน (ใช้สูตรเดียวกันทั้งภาพรวม รายเดือน รายหอ)
            ต้องลงรหัส = ระดับ NAF รุนแรงที่สุดเป็น B/C
            ความครบถ้วน = B/C ที่จำหน่ายแล้วมีรหัส E40–E46 ÷ B/C ที่จำหน่ายแล้ว (ตัวชี้วัด HA)
            ตกหล่น     = B/C ที่จำหน่ายแล้วไม่มีรหัส ÷ B/C ที่จำหน่ายแล้ว
        */
        type Pt = (typeof patients)[number];
        const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
        const tally = (list: Pt[]) => {
            const count = (st: CodingStatus) => list.filter(p => p.status === st).length;
            const need = list.filter(p => p.worst !== 'A');
            const needDch = need.filter(p => p.dch_at);
            const codedDch = needDch.filter(p => p.status === 'coded_match' || p.status === 'coded_review').length;
            const missing = count('missing_discharged');
            return {
                assessed: list.length,
                assessments: list.reduce((n, p) => n + p.rounds.length, 0),
                levels: { A: list.filter(p => p.worst === 'A').length, B: list.filter(p => p.worst === 'B').length, C: list.filter(p => p.worst === 'C').length },
                need_code: need.length,
                coded: need.filter(p => p.status === 'coded_match' || p.status === 'coded_review').length,
                coded_match: count('coded_match'),
                coded_review: count('coded_review'),
                pending_admitted: count('pending_admitted'),
                missing_discharged: missing,
                need_discharged: needDch.length,
                coded_discharged: codedDch,
                completeness: pct(codedDch, needDch.length),
                missing_rate: pct(missing, needDch.length),
                his_unknown: count('his_unknown'),
            };
        };
        const missingList = patients.filter(p => p.status === 'missing_discharged');
        const codingDays = patients.filter(p => p.worst !== 'A').map(p => p.coding_days).filter((x): x is number => x !== null).sort((a, b) => a - b);
        const summary = {
            ...tally(patients),
            not_coded: patients.filter(p => p.status === 'pending_admitted' || p.status === 'missing_discharged').length,
            missing_stale: missingList.filter(p => (p.days_since_dch ?? 0) > STALE_DAYS).length,
            not_required: patients.filter(p => p.status === 'not_required').length,
            a_with_code: patients.filter(p => p.worst === 'A' && (p.codes?.length ?? 0) > 0).length,
            median_coding_days: codingDays.length ? codingDays[Math.floor((codingDays.length - 1) / 2)] : null,
            discharged: patients.filter(p => p.dch_at).length,
            with_body: patients.filter(p => p.has_body).length,
        };

        /* รายเดือนตามเกณฑ์วันที่ที่เลือก (เดือนที่ประเมินครั้งแรก หรือเดือนที่จำหน่าย) */
        const monthOf = (p: Pt) => (basis === 'dch' ? p.dch_at : p.first_at)?.slice(0, 7) ?? null;
        const months = [...new Set(patients.map(monthOf).filter((m): m is string => !!m))].sort();
        const monthly = months.map(month => ({ month, ...tally(patients.filter(p => monthOf(p) === month)) }));
        const wardKeys = [...new Set(patients.map(p => p.ward_name ?? 'ไม่ระบุหอ'))];
        const by_ward = wardKeys
            .map(ward_name => ({ ward_name, ward_code: patients.find(p => (p.ward_name ?? 'ไม่ระบุหอ') === ward_name)?.ward_code ?? null, ...tally(patients.filter(p => (p.ward_name ?? 'ไม่ระบุหอ') === ward_name)) }))
            .sort((a, b) => b.missing_discharged - a.missing_discharged || b.need_code - a.need_code);
        const order: Record<CodingStatus, number> = { missing_discharged: 0, coded_review: 1, pending_admitted: 2, his_unknown: 3, coded_match: 4, not_required: 5 };
        patients.sort((a, b) => order[a.status] - order[b.status] || (b.days_since_dch ?? -1) - (a.days_since_dch ?? -1) || (b.first_at ?? '').localeCompare(a.first_at ?? ''));

        return {
            success: true,
            data: {
                params: { date_from: from, date_to: to, basis, wards: [...wardSet], stale_days: STALE_DAYS, his_ok: hisData !== null, generated_at: fmtLocal(now) },
                summary, monthly, by_ward, patients,
            },
        };
    } catch (error) {
        if (isMissingTable(error)) return fail(set, 503, 'ฐานข้อมูลยังไม่พร้อม (ต้องรัน sql/2026-12-09_nutrition_naf.sql)');
        console.error('NAF ICD tracking error:', error);
        return fail(set, 500, 'Internal Server Error');
    }
};

/** คะแนนรายข้อที่ได้ > 0 พร้อมคำตอบที่เลือก ให้โภชนากรเห็นว่าคะแนนมาจากไหน */
const itemDetail = (items: Record<string, unknown>, answers: Record<string, unknown>) => {
    const out: { label: string; answer: string; score: number }[] = [];
    const sc = (k: string) => Number(items[k] ?? 0) || 0;
    for (const [k, spec] of Object.entries(NAF_SINGLE)) {
        const opt = spec.options.find(o => o.value === answers[k]);
        if (sc(k) > 0 && opt) out.push({ label: spec.title, answer: opt.label, score: sc(k) });
    }
    if (sc('bmi') > 0) out.push({ label: '2.2 BMI', answer: '', score: sc('bmi') });
    if (sc('albumin') > 0) out.push({ label: 'Albumin', answer: '', score: sc('albumin') });
    if (sc('tlc') > 0) out.push({ label: 'TLC', answer: '', score: sc('tlc') });
    for (const [k, spec] of Object.entries(NAF_MULTI)) {
        const picked = Array.isArray(answers[k]) ? answers[k] as string[] : [];
        if (sc(k) > 0) out.push({ label: spec.title, answer: picked.map(v => spec.options.find(o => o.value === v)?.label ?? v).join(', '), score: sc(k) });
    }
    const ds = Array.isArray(answers.diseases) ? answers.diseases as string[] : [];
    if (sc('disease') > 0) {
        const names = ds.map(v => {
            const d = NAF_DISEASES.find(x => x.value === v);
            const other = v === 'other_3' ? answers.disease_other_3 : v === 'other_6' ? answers.disease_other_6 : null;
            return other ? `${d?.label ?? v}: ${other}` : (d?.label ?? v);
        });
        out.push({ label: '8. โรคที่เป็นอยู่', answer: names.join(', '), score: sc('disease') });
    }
    return out;
};

export const getNafIcdDetail = async ({ params, set }: Context) => {
    const an = String((params as { an?: string }).an ?? '').trim();
    if (!an || an.length > 20) return fail(set, 400, 'กรุณาระบุ AN');
    try {
        const nafs = await nurse`
            SELECT round, assess_datetime, ward_name, total_score, naf_level, weight_kg::float8 AS weight_kg, height_cm::float8 AS height_cm,
                   bmi::float8 AS bmi, albumin_gdl::float8 AS albumin_gdl, tlc, items, answers, nurse_name, info_source, initial_diagnosis, note
            FROM nutrition_naf_assessments
            WHERE an = ${an} AND is_deleted IS NOT TRUE
            ORDER BY round`;
        if (!nafs.length) return fail(set, 404, 'AN นี้ยังไม่มีผลประเมิน NAF');
        const [adm] = await nurse`
            SELECT hn, patient_name, min(reg_datetime) OVER () AS first_reg
            FROM admission_list WHERE an = ${an} ORDER BY reg_datetime DESC NULLS LAST LIMIT 1`;
        const body = await registerBodyOf(an).catch(() => null);

        let hisInfo: Record<string, unknown> | null = null;
        let diagnoses: Record<string, unknown>[] | null = null;
        try {
            const [a] = await his.query<RowDataPacket[]>(
                `SELECT i.hn, i.regdate, i.regtime, i.dchdate, i.dchtime, w.name AS ward_name, d.name AS dchstts_name
                 FROM ipt i LEFT JOIN ward w ON w.ward = i.ward LEFT JOIN dchstts d ON d.dchstts = i.dchstts
                 WHERE i.an = ?`, [an]);
            if (a[0]) {
                const r = a[0], dd = ymd(r.dchdate), rd = ymd(r.regdate);
                hisInfo = { hn: r.hn, reg_at: rd ? `${rd} ${hms(r.regtime)}` : null, dch_at: dd ? `${dd} ${hms(r.dchtime)}` : null, ward_name: r.ward_name ?? null, dchstts: r.dchstts_name ?? null };
            }
            const [d] = await his.query<RowDataPacket[]>(
                `SELECT UPPER(x.icd10) AS icd10, x.diagtype, t.name AS diagtype_name, c.name, c.tname, x.entry_datetime
                 FROM iptdiag x
                 LEFT JOIN icd101 c ON c.code = x.icd10
                 LEFT JOIN diagtype t ON t.diagtype = x.diagtype
                 WHERE x.an = ?
                 ORDER BY x.diagtype, x.entry_datetime`, [an]);
            diagnoses = d.map(r => ({
                icd10: dotted(String(r.icd10)), raw: String(r.icd10), diagtype: r.diagtype, diagtype_name: r.diagtype_name ?? null,
                name: r.name ?? null, tname: r.tname ?? null, entry_at: r.entry_datetime ? fmtLocal(r.entry_datetime) : null,
                is_e4: IS_E4(String(r.icd10)),
            }));
        } catch (e) {
            console.error('NAF ICD detail HIS error:', e);
        }

        const rounds = nafs.map(r => ({
            round: Number(r.round), at: fmtLocal(r.assess_datetime), ward_name: r.ward_name, score: Number(r.total_score), level: r.naf_level as NafLevel,
            weight_kg: r.weight_kg, height_cm: r.height_cm, bmi: r.bmi, albumin_gdl: r.albumin_gdl, tlc: r.tlc,
            nurse_name: r.nurse_name, info_source: r.info_source, initial_diagnosis: r.initial_diagnosis, note: r.note,
            items: itemDetail((r.items ?? {}) as Record<string, unknown>, (r.answers ?? {}) as Record<string, unknown>),
        }));
        const worst = rounds.reduce<NafLevel>((w, r) => (LEVEL_RANK[r.level] > LEVEL_RANK[w] ? r.level : w), 'A');
        const e4 = diagnoses ? diagnoses.filter(d => d.is_e4) : null;
        const status = codingStatus({ worst, codes: e4 ? e4.map(d => String(d.raw)) : null, discharged: !!hisInfo?.dch_at });

        return {
            success: true,
            data: {
                an, hn: adm?.hn ?? hisInfo?.hn ?? null, name: adm?.patient_name ?? null,
                first_reg: fmtLocal(adm?.first_reg), body, his: hisInfo, his_ok: diagnoses !== null,
                rounds, worst, expected: EXPECTED_CODE[worst], status,
                e4: e4?.map(d => ({ ...d, matches: codeMatches(worst, String(d.raw)) })) ?? null,
                diagnoses,
            },
        };
    } catch (error) {
        if (isMissingTable(error)) return fail(set, 503, 'ฐานข้อมูลยังไม่พร้อม');
        console.error('NAF ICD detail error:', error);
        return fail(set, 500, 'Internal Server Error');
    }
};
