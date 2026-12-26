/**
 * แจ้งเตือน NSTE-CARE เข้ากลุ่ม LINE ผ่าน MOPH Notify (ช่องทางเดียวกับแจ้งซ่อมคอมพิวเตอร์ของ ERP)
 *
 * HIS ไม่มีสัญญาณบอกว่ามีผลใหม่ จึงเช็กเองทุก 1 นาที: ผล Troponin ที่ห้องแล็บยืนยันแล้วและสูงกว่าเกณฑ์ตามเพศ
 *
 * ส่งเมื่อ (นับต่อ 1 visit)
 *   first — พบค่าสูงกว่าเกณฑ์ครั้งแรก
 *   level — เคยแจ้งว่าสูง แล้วขึ้นถึง ≥ 5 เท่าของเกณฑ์
 *   rise  — สูงขึ้นจากค่าล่าสุดที่แจ้งไป ≥ 20%
 * นอกนั้นไม่ส่ง (ค่าทรงหรือลดลง) เพื่อไม่ให้กลุ่มชินกับเสียงเตือน
 *
 * ชื่อผู้ป่วยแบบปกปิด (นายสมช*** ****) ไม่มี HN AN VN หรือเลขใบ Lab — ตามหาจากหอ/เตียง ต้นชื่อ เพศ อายุ และเวลา
 *
 * .env
 *   NSTE_ALERT_TRANSPORT = mophnotify (ส่งจริง) | console (ลง log อย่างเดียว ไม่ส่ง) | off (ค่าเริ่มต้น)
 *   MOPH_NOTIFY_BASE_URL · NSTE_CARE_CLIENT_ID · NSTE_CARE_SECRET_ID — กลุ่ม LINE ผูกกับคู่ client/secret นี้ ห้ามลง log
 *   NSTE_ALERT_APP_URL (ไม่บังคับ) — ที่อยู่หน้าเว็บ มีแล้วการ์ดจะมีปุ่มเปิดระบบ
 */
import { nurse } from '../db';
import { logJob } from '../middlewares/loggerMiddleware';
import { alertExtras, recentHighTroponin, type AlertExtras, type DrugClass, type TropResult } from './nsteHis';
import { HOSPITAL } from './mophPromptOtp';

const POLL_MS = 60_000;
/** ผลที่รายงานเก่ากว่านี้ไม่ส่ง — เผื่อเซิร์ฟเวอร์ปิดไปชั่วคราว แต่ไม่ย้อนไปแจ้งเรื่องที่ผ่านไปนานแล้ว */
const LOOKBACK_HOURS = 3;
const RISE_RATIO = 1.2;
const MAX_ATTEMPTS = 5;

export type NsteAlertKind = 'first' | 'level' | 'rise';
const ENV = ['MOPH_NOTIFY_BASE_URL', 'NSTE_CARE_CLIENT_ID', 'NSTE_CARE_SECRET_ID'] as const;
const transport = () => (process.env.NSTE_ALERT_TRANSPORT || 'off').trim().toLowerCase();

/** ผลนี้ควรส่งไหม เทียบกับที่เคยแจ้งไปแล้วใน visit เดียวกัน (เรียงเก่าไปใหม่) */
export const alertKind = (r: Pick<TropResult, 'value_num' | 'flag'>, sent: { value_num: number; flag: string }[]): NsteAlertKind | null => {
    if (!sent.length) return 'first';
    if (r.flag === 'very_high' && !sent.some(x => x.flag === 'very_high')) return 'level';
    return r.value_num >= sent[sent.length - 1].value_num * RISE_RATIO ? 'rise' : null;
};

/* ---------- ข้อความ ---------- */

const MONTH = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const thaiDt = (v: string | null) => {
    const m = v?.match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}:\d{2}))?/);
    return m ? `${Number(m[3])} ${MONTH[Number(m[2]) - 1]}${m[4] ? ` ${m[4]} น.` : ''}` : '-';
};
const minutesBetween = (a: string | null, b: string | null) => {
    if (!a || !b || a.length < 16 || b.length < 16) return null;
    const n = Math.round((Date.parse(b.replace(' ', 'T')) - Date.parse(a.replace(' ', 'T'))) / 60_000);
    return n >= 0 ? n : null;
};
const durationTh = (n: number) => (n < 60 ? `${n} นาที` : `${Math.floor(n / 60)} ชม.${n % 60 ? ` ${n % 60} นาที` : ''}`);

const TITLE: Record<NsteAlertKind, string> = {
    first: 'พบผล Troponin สูงกว่าเกณฑ์',
    level: 'Troponin ขึ้นถึงระดับสูงมาก',
    rise: 'Troponin สูงขึ้นจากครั้งก่อน',
};

const MED_LABEL: [DrugClass, string][] = [
    ['aspirin', 'Aspirin'], ['p2y12', 'P2Y12 inhibitor'], ['anticoag', 'Anticoagulant'],
    ['statin', 'Statin'], ['beta_blocker', 'Beta-blocker'], ['acei_arb', 'ACEI/ARB'],
];
/** แสดงรหัสเจ็บหน้าอก/หัวใจขาดเลือดแบบมีจุด R074 → R07.4 */
const icdDot = (c: string) => (c.length > 3 ? `${c.slice(0, 3)}.${c.slice(3)}` : c);
const has = (v: unknown) => v !== null && v !== undefined && v !== '' && Number(v) > 0;

/** extra = null (ดึงข้อมูลประกอบไม่ได้) การ์ดยังส่งได้ มีแค่ผลแล็บกับตำแหน่ง */
export const buildNsteCard = (r: TropResult, kind: NsteAlertKind, extra: AlertExtras | null = null, appUrl = process.env.NSTE_ALERT_APP_URL?.trim()) => {
    const severe = r.flag === 'very_high';
    const color = severe ? '#b91c1c' : '#c2410c';
    const tint = severe ? '#fef2f2' : '#fff7ed';
    const unit = r.unit ?? '';
    const times = Math.round((r.value_num / r.ref_upper) * 10) / 10;
    const title = kind === 'first' && severe ? 'พบผล Troponin สูงมาก' : TITLE[kind];
    const where = `${r.location}${r.bed ? ` · เตียง ${r.bed}` : ''}`;
    const change = r.prev && r.prev.value_num > 0 ? Math.round(((r.value_num - r.prev.value_num) / r.prev.value_num) * 100) : null;
    const wait = minutesBetween(r.arrive_at, r.report_at);
    /* ผลทุกครั้งจนถึงใบนี้ — ใบที่ออกทีหลังไม่เอามาปน การ์ดต้องเล่าเรื่องของผลใบนี้ */
    const series = (extra?.troponin ?? []).filter(t => !r.order_at || t.order_at <= r.order_at);
    const v = extra?.vitals;
    const vitals = !v ? null : [
        has(v.bps) ? `BP ${v.bps}/${v.bpd ?? '-'}` : null, has(v.pulse) ? `HR ${v.pulse}` : null,
        has(v.rr) ? `RR ${v.rr}` : null, has(v.o2sat) ? `SpO₂ ${v.o2sat}%` : null,
    ].filter(Boolean).join(' · ') || 'ไม่มีข้อมูลใน HIS';
    const given = extra ? MED_LABEL.filter(([k]) => extra.meds[k]) : [];
    const notFound = extra ? MED_LABEL.filter(([k]) => !extra.meds[k]) : [];
    const rows: [string, string][] = [
        ...(r.masked_name ? [['ชื่อผู้ป่วย', r.masked_name] as [string, string]] : []),
        [r.masked_name ? 'เพศ/อายุ' : 'ผู้ป่วย', [r.sex, r.age_y === null ? null : `อายุ ${r.age_y} ปี`].filter(Boolean).join(' ') || '-'],
        ['มาถึง', `${thaiDt(r.arrive_at)} (${r.entry_point})`],
        ['สั่งตรวจ', thaiDt(r.order_at)],
        ['รายงานผล', `${thaiDt(r.report_at)}${wait === null ? '' : ` · ${durationTh(wait)} หลังมาถึง`}`],
        ...(series.length > 1
            ? [[`ตรวจ ${series.length} ครั้ง`, series.slice(-5).map(t => t.value).join(' → ')] as [string, string]]
            : r.prev ? [['ครั้งก่อน', `${r.prev.value} ${unit} · ${thaiDt(r.prev.order_at)}`] as [string, string]] : []),
        ...(vitals ? [['แรกรับ', vitals] as [string, string]] : []),
        ...(extra?.icd10.length ? [['ICD-10', extra.icd10.slice(0, 5).map(icdDot).join(', ')] as [string, string]] : []),
        ...(extra?.egfr?.value ? [['eGFR', `${extra.egfr.value} (${thaiDt(extra.egfr.date)})`] as [string, string]] : []),
    ];
    const medRows: [string, string][] = extra ? [
        ...given.map(([k, label]) => [label, `สั่ง ${thaiDt(extra.meds[k])}`] as [string, string]),
        ...(notFound.length ? [['ไม่พบการสั่ง', notFound.map(([, label]) => label).join(', ')] as [string, string]] : []),
    ] : [];
    const row = ([label, value]: [string, string]) => ({
        type: 'box', layout: 'baseline', spacing: 'sm',
        contents: [
            { type: 'text', text: label, size: 'sm', color: '#6b7280', flex: 3 },
            { type: 'text', text: value, size: 'sm', weight: 'bold', color: '#111827', flex: 7, wrap: true },
        ],
    });

    return {
        messages: [{
            type: 'flex',
            /* ขึ้นบนหน้าจอล็อก — บอกแค่เรื่องกับจุดบริการ */
            altText: `NSTE-CARE: ${title} · ${r.location}`,
            contents: {
                type: 'bubble', size: 'mega',
                header: {
                    type: 'box', layout: 'vertical', paddingAll: '18px', backgroundColor: color,
                    contents: [
                        { type: 'text', text: 'NSTE-CARE', size: 'xs', weight: 'bold', color: '#ffffff' },
                        { type: 'text', text: title, size: 'lg', weight: 'bold', color: '#ffffff', wrap: true, margin: 'xs' },
                        { type: 'text', text: HOSPITAL, size: 'xs', color: '#ffffff', margin: 'xs' },
                    ],
                },
                body: {
                    type: 'box', layout: 'vertical', paddingAll: '18px',
                    contents: [
                        { type: 'text', text: where, size: 'md', weight: 'bold', color: '#111827', wrap: true },
                        {
                            type: 'box', layout: 'vertical', margin: 'lg', paddingAll: '14px', cornerRadius: 'md', backgroundColor: tint,
                            contents: [
                                { type: 'text', text: 'hs-Troponin I', size: 'xs', color: '#6b7280' },
                                {
                                    type: 'box', layout: 'baseline', spacing: 'sm',
                                    contents: [
                                        { type: 'text', text: r.value, size: '3xl', weight: 'bold', color, flex: 0 },
                                        { type: 'text', text: unit || ' ', size: 'sm', color: '#374151', flex: 0 },
                                    ],
                                },
                                { type: 'text', text: `${times} เท่าของเกณฑ์ (ปกติ < ${r.ref_upper} ${unit})`, size: 'sm', color: '#374151', wrap: true },
                                ...(change === null ? [] : [{
                                    type: 'text', size: 'sm', weight: 'bold', color, wrap: true, margin: 'sm',
                                    text: change > 0 ? `เพิ่มขึ้น ${change}% จากครั้งก่อน` : change < 0 ? `ลดลง ${-change}% จากครั้งก่อน` : 'เท่ากับครั้งก่อน',
                                }]),
                            ],
                        },
                        { type: 'box', layout: 'vertical', margin: 'lg', spacing: 'sm', contents: rows.map(row) },
                        ...(medRows.length ? [
                            { type: 'separator', margin: 'lg' },
                            { type: 'text', text: 'ยาที่สั่งใน HIS (ณ เวลาแจ้ง)', size: 'sm', weight: 'bold', color: '#111827', margin: 'lg' },
                            { type: 'box', layout: 'vertical', margin: 'md', spacing: 'sm', contents: medRows.map(row) },
                        ] : []),
                        { type: 'separator', margin: 'lg' },
                        { type: 'text', text: 'โปรดประเมินอาการร่วมกับ ECG และเปิดเคสใน NSTE-CARE', size: 'sm', weight: 'bold', color: '#111827', wrap: true, margin: 'lg' },
                        { type: 'text', text: 'แจ้งอัตโนมัติจากผลแล็บ ไม่ใช่การวินิจฉัย ตรวจสอบตัวผู้ป่วยใน HIS ก่อนทุกครั้ง', size: 'xs', color: '#6b7280', wrap: true, margin: 'sm' },
                    ],
                },
                ...(appUrl && /^https?:\/\//.test(appUrl) ? {
                    footer: {
                        type: 'box', layout: 'vertical', paddingAll: '14px',
                        contents: [{
                            type: 'button', style: 'primary', color, height: 'sm',
                            action: { type: 'uri', label: 'เปิด NSTE-CARE', uri: `${appUrl.replace(/\/+$/, '')}/special/nste-care` },
                        }],
                    },
                } : {}),
            },
        }],
    };
};

/* ---------- ส่ง ---------- */

/** ส่งเข้ากลุ่ม — คืน null ถ้าสำเร็จ หรือสาเหตุ (ไม่มี client/secret ปน) */
export const postMophNotify = async (payload: object): Promise<string | null> => {
    const env = (k: typeof ENV[number]) => process.env[k]!.trim();
    try {
        const res = await fetch(`${env('MOPH_NOTIFY_BASE_URL').replace(/\/+$/, '')}/api/notify/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'client-key': env('NSTE_CARE_CLIENT_ID'), 'secret-key': env('NSTE_CARE_SECRET_ID') },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(15_000),
        });
        const raw = await res.text().catch(() => '');
        let j: Record<string, unknown> = {};
        try { j = JSON.parse(raw) ?? {}; } catch { /* ไม่ใช่ JSON */ }
        /* บางครั้งตอบ HTTP 200 แต่รหัสข้างในบอกว่าไม่สำเร็จ */
        const code = Number(j.message_code ?? j.status ?? j.code ?? NaN);
        if (res.ok && (Number.isNaN(code) || (code >= 200 && code < 300))) return null;
        return `HTTP ${res.status}${Number.isNaN(code) ? '' : ` code ${code}`} ${String(j.message ?? '').slice(0, 150)}`.trim();
    } catch (e) {
        return `เชื่อมต่อไม่ได้ (${(e as Error)?.name ?? 'error'})`;
    }
};

/**
 * จองผลนี้ก่อนส่ง — เครื่องอื่นหรือรอบถัดไปจะจองซ้ำไม่ได้
 * ที่ส่งไม่สำเร็จ หรือค้างสถานะ sending เกิน 5 นาที (โปรเซสดับกลางคัน) จองใหม่ได้ ยอมเสี่ยงส่งซ้ำดีกว่าไม่ถึง
 */
const claim = async (r: TropResult): Promise<number | null> => {
    const [row] = await nurse`
        INSERT INTO nste_alerts (vn, lab_order_number, lab_items_code, result_value, value_num, flag, reported_at)
        VALUES (${r.vn}, ${r.lab_order_number}, ${r.lab_items_code}, ${r.value}, ${r.value_num}, ${r.flag}, ${r.report_at})
        ON CONFLICT (lab_order_number, lab_items_code, result_value) DO UPDATE
            SET status = 'sending', attempts = nste_alerts.attempts + 1, updated_at = now()
            WHERE nste_alerts.attempts < ${MAX_ATTEMPTS}
              AND (nste_alerts.status = 'failed' OR (nste_alerts.status = 'sending' AND nste_alerts.updated_at < now() - interval '5 minutes'))
        RETURNING alert_id`;
    return row ? Number(row.alert_id) : null;
};

/** โหมด console ไม่เขียนฐานข้อมูล ไม่งั้นเครื่อง dev จะจองผลไปก่อนเครื่องจริง */
const seenInConsole = new Map<string, { value_num: number; flag: string }[]>();
const doneInConsole = new Set<string>();

const JOB = 'NSTE_ALERT';
const KIND_TH: Record<NsteAlertKind, string> = { first: 'พบครั้งแรก', level: 'ขึ้นถึงระดับสูงมาก', rise: 'สูงขึ้นจากที่แจ้งไว้' };
const NOT_SENT = 'ไม่ส่ง (ไม่ได้สูงขึ้นจากที่แจ้งไว้)';

/**
 * ลง log ทุกรอบ 1 แถว (รู้ว่ายังทำงานอยู่) และอีก 1 แถวต่อผลใหม่ พร้อม HN ให้ตามหาผู้ป่วยได้
 * HN ลงเฉพาะครั้งที่พบ ไม่ซ้ำทุกนาที — ไฟล์ log มี HN แล้ว อย่าส่งออกนอกโรงพยาบาล (ลบเองใน 45 วัน)
 */
const scan = async (mode: string) => {
    const t0 = performance.now();
    const results = await recentHighTroponin(LOOKBACK_HOURS);
    const n = { sent: 0, skipped: 0, failed: 0 };
    const logResult = (r: TropResult, what: string, status = 200) => logJob(JOB,
        `พบ HN ${r.hn} · ${r.location}${r.bed ? ` เตียง ${r.bed}` : ''} · Troponin ${r.value} ${r.unit ?? ''} (รายงาน ${r.report_at.slice(11)}) → ${what}`, status);
    await handleResults(mode, results, n, logResult);
    const fresh = n.sent + n.skipped + n.failed;
    await logJob(JOB, `เช็กผล ${LOOKBACK_HOURS} ชม. ล่าสุด: สูงกว่าเกณฑ์ ${results.length} ผล · `
        + (fresh ? `ใหม่ ${fresh} (${mode === 'console' ? 'ถ้าเปิดจริงจะส่ง' : 'ส่ง'} ${n.sent} · ไม่ส่ง ${n.skipped} · ล้มเหลว ${n.failed})` : 'ไม่มีผลใหม่'),
        n.failed ? 500 : 200, performance.now() - t0);
};

const handleResults = async (
    mode: string, results: TropResult[], n: { sent: number; skipped: number; failed: number },
    logResult: (r: TropResult, what: string, status?: number) => Promise<void>,
) => {
    for (const r of results) {
        if (mode === 'console') {
            const key = `${r.lab_order_number}|${r.lab_items_code}|${r.value}`;
            if (doneInConsole.has(key)) continue;
            doneInConsole.add(key);
            const sent = seenInConsole.get(r.vn) ?? [];
            const kind = alertKind(r, sent);
            if (kind) seenInConsole.set(r.vn, [...sent, r]);
            if (kind) n.sent++; else n.skipped++;
            await logResult(r, kind ? `โหมด console ไม่ได้ส่งจริง (${KIND_TH[kind]})` : NOT_SENT);
            continue;
        }
        const id = await claim(r);
        if (id === null) continue;
        const sent = await nurse`SELECT value_num, flag FROM nste_alerts WHERE vn = ${r.vn} AND status = 'sent' ORDER BY sent_at`;
        const kind = alertKind(r, sent.map(x => ({ value_num: Number(x.value_num), flag: String(x.flag) })));
        if (!kind) {
            await nurse`UPDATE nste_alerts SET status = 'skipped', updated_at = now() WHERE alert_id = ${id}`;
            n.skipped++;
            await logResult(r, NOT_SENT);
            continue;
        }
        const extra = await alertExtras(r.vn).catch(e => {
            void logJob(JOB, `ดึงข้อมูลประกอบไม่ได้ ส่งเฉพาะผลแล็บ: ${(e as Error)?.message ?? e}`, 500);
            return null;
        });
        const error = await postMophNotify(buildNsteCard(r, kind, extra));
        await nurse`
            UPDATE nste_alerts SET kind = ${kind}, status = ${error ? 'failed' : 'sent'}, last_error = ${error},
                   sent_at = ${error ? null : new Date()}, updated_at = now()
            WHERE alert_id = ${id}`;
        if (error) n.failed++; else n.sent++;
        await logResult(r, error ? `ส่งไม่สำเร็จ #${id}: ${error}` : `ส่งแล้ว #${id} (${KIND_TH[kind]})`, error ? 500 : 200);
    }
};

export const startNsteAlert = () => {
    const mode = transport();
    if (mode === 'off') return;
    if (mode !== 'mophnotify' && mode !== 'console') {
        void logJob(JOB, `ไม่รู้จัก NSTE_ALERT_TRANSPORT=${mode}`, 500);
        return;
    }
    const missing = mode === 'mophnotify' ? ENV.filter(k => !process.env[k]?.trim()) : [];
    if (missing.length) {
        void logJob(JOB, `ยังไม่ได้ตั้ง ${missing.join(' / ')} ใน .env`, 500);
        return;
    }
    let running = false;
    const tick = async () => {
        if (running) return; // รอบก่อนยังไม่จบ (HIS หรือ MOPH ช้า) ไม่ซ้อน
        running = true;
        try {
            await scan(mode);
        } catch (e) {
            const msg = (e as { code?: string })?.code === '42P01'
                ? 'ยังไม่มีตาราง nste_alerts (รัน sql/2026-12-26_nste_alerts.sql)' : String((e as Error)?.message ?? e);
            await logJob(JOB, `เช็กผลไม่สำเร็จ: ${msg}`, 500);
        } finally {
            running = false;
        }
    };
    void logJob(JOB, `เปิดใช้งาน (${mode}) เช็กผลทุก ${POLL_MS / 1000} วินาที`);
    setTimeout(() => { void tick(); }, 10_000);
    setInterval(() => { void tick(); }, POLL_MS);
};
