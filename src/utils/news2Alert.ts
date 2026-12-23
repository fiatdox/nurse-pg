/**
 * แจ้งเตือน NEWS2 ถึงเกณฑ์ ไปที่ LINE หมอพร้อม (MOPH Alert) ของเจ้าหน้าที่ประจำหอเดียวกับผู้ป่วย
 *
 * เกณฑ์ส่ง: NEWS2 ≥ 5 (เกณฑ์ตาม RRT ของโรงพยาบาล) หรือมีข้อใดข้อหนึ่งได้ 3 คะแนน
 * ผู้รับ: รายชื่อใน "ตั้งค่าหอผู้ป่วยปฏิบัติงาน" (ward_staffs) ของหอที่บันทึก ยกเว้นคนบันทึกเอง
 *        ส่งตามเลขบัตรประชาชนใน core_kon.users — คนที่ยังไม่ผูก LINE หมอพร้อมจะไม่ได้รับ
 *
 * ข้อความไม่มีชื่อผู้ป่วย HN หรือ AN — LINE ส่งต่อ/แคปหน้าจอได้ และข้อความอยู่บนเซิร์ฟเวอร์ภายนอก
 * มีแค่หอ เตียง คะแนน ข้อที่ได้ 3 และเวลาที่วัด พอให้คนในหอรู้ว่าต้องไปดูเตียงไหน
 *
 * เปิดด้วย NEWS2_ALERT_TRANSPORT ใน .env (ไม่ตั้ง = ปิด)
 *   mophprompt — ส่งจริงผ่าน MOPH Alert (ใช้ค่า MOPH_ALERT_* ชุดเดียวกับ OTP)
 *   console    — พิมพ์สรุปลง log ไม่ส่งจริง ใช้ทดสอบบนเครื่อง dev (ไม่พิมพ์เลขบัตร)
 *   off        — ไม่ทำอะไร
 * ค่าเริ่มต้นเป็นปิด เพราะเครื่อง dev ใช้ .env ชุดเดียวกับของจริง เปิดเองโดยไม่ตั้งใจจะส่งข้อความถึงเจ้าหน้าที่จริง
 *
 * ทำงานเบื้องหลังหลังบันทึกสำเร็จ — ส่งไม่ได้ก็ไม่ทำให้การบันทึกสัญญาณชีพล้ม
 */
import type { RowDataPacket } from 'mysql2';
import { nurse, core_kon, his } from '../db';
import { validCid } from './staffOtp';
import { postMophAlert, mophAlertMissingEnv, HOSPITAL } from './mophPromptOtp';
import type { News2Result } from './news2';

/** เกณฑ์ตาม RRT ของโรงพยาบาล — ตรงกับ RRT_NEWS2_THRESHOLD ใน rrtController */
export const NEWS2_ALERT_SCORE = 5;
/** วัดซ้ำภายในช่วงนี้แล้วคะแนนไม่สูงขึ้น ไม่ส่งซ้ำ — คนในหอรู้แล้ว ส่งอีกจะกลายเป็นเสียงรบกวน */
const REPEAT_WINDOW_MIN = 60;
/** บันทึกย้อนหลังเกินนี้ไม่ส่ง — เหตุการณ์ผ่านไปแล้ว แจ้งตอนนี้ทำให้คนรีบไปดูเตียงผิดเวลา */
const MAX_LATE_MIN = 120;
/** ส่งพร้อมกันกี่คน — ไม่ยิงทั้งหอทีเดียว */
const CONCURRENCY = 5;

const transport = () => (process.env.NEWS2_ALERT_TRANSPORT || 'off').trim().toLowerCase();

export const news2AlertDue = (n: News2Result | null): n is News2Result =>
    !!n && n.score !== null && (n.score >= NEWS2_ALERT_SCORE || n.hasSingleThree);

const RISK_TH: Record<string, string> = {
    high: 'สูง', medium: 'ปานกลาง', low_medium: 'ต่ำ–ปานกลาง (มีข้อได้ 3)', low: 'ต่ำ',
};
const RISK_COLOR: Record<string, string> = { high: '#b91c1c', medium: '#c2410c', low_medium: '#a16207', low: '#15803d' };

export interface News2AlertInput {
    an: string;
    wardCode: string;
    wardName: string;
    recordDatetime: Date;
    news2: News2Result;
    /** user id ใน core_kon ของคนบันทึก — ไม่ส่งหาตัวเอง */
    actorUserId: number | null;
    actorName: string;
    /** id ของแถวที่เพิ่งบันทึก — ใช้ตัดออกตอนหาการวัดครั้งก่อน */
    recordId: number;
}

const fmtTime = (d: Date) =>
    d.toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' น.';

/** มีการวัดของผู้ป่วยคนเดียวกันที่ถึงเกณฑ์อยู่แล้วในชั่วโมงก่อนหน้า และคะแนนไม่ได้สูงขึ้น */
const alreadyAlerted = async (a: News2AlertInput): Promise<boolean> => {
    const since = new Date(a.recordDatetime.getTime() - REPEAT_WINDOW_MIN * 60_000);
    const [prev] = await nurse`
        SELECT MAX(news2_score)::int AS top
        FROM nursing_vital_records
        WHERE an = ${a.an} AND id <> ${a.recordId} AND is_deleted IS NOT TRUE
          AND record_datetime >= ${since} AND record_datetime <= ${a.recordDatetime}
          AND (news2_score >= ${NEWS2_ALERT_SCORE} OR (news2_breakdown->>'hasSingleThree')::boolean IS TRUE)
    `;
    const top = prev?.top;
    return top !== null && top !== undefined && Number(top) >= (a.news2.score ?? 0);
};

/** เลขบัตรของเจ้าหน้าที่ประจำหอ (ไม่รวมคนบันทึก) — ห้ามลง log */
const wardRecipients = async (wardCode: string, exceptUserId: number | null): Promise<string[]> => {
    const staff = await nurse`
        SELECT DISTINCT s.user_id
        FROM ward_staffs ws JOIN staffs s ON s.staff_id = ws.staff_id
        WHERE ws.ward = ${wardCode} AND s.is_active = 'Y' AND s.user_id IS NOT NULL
    `;
    const ids = staff.map(r => Number(r.user_id)).filter(id => Number.isFinite(id) && id !== exceptUserId);
    if (ids.length === 0) return [];
    const users = await core_kon`SELECT id_card FROM users WHERE id IN ${core_kon(ids)}`;
    return [...new Set(users.map(u => validCid(u.id_card)).filter((c): c is string => !!c))];
};

/** เตียงจาก HIS (อ่านอย่างเดียว) — ไม่ได้ก็ไม่เป็นไร ข้อความยังมีหอกับคะแนน */
const bedOf = async (an: string): Promise<string> => {
    try {
        const [rows] = await his.execute<RowDataPacket[]>('SELECT bedno FROM iptadm WHERE an = ? LIMIT 1', [an]);
        return String(rows[0]?.bedno ?? '').trim();
    } catch {
        return '';
    }
};

export const buildPayload = (cid: string, a: News2AlertInput, bed: string) => {
    const n = a.news2;
    const risk = n.risk ?? 'low';
    const title = `แจ้งเตือน NEWS2 ${n.score} · ${a.wardName || a.wardCode}`;
    const where = `${a.wardName || a.wardCode}${bed ? ` · เตียง ${bed}` : ''}`;
    const threes = n.params.filter(p => p.score === 3).map(p => p.label);
    const lines = [
        `${where}`,
        `NEWS2 ${n.score} คะแนน · ความเสี่ยง${RISK_TH[risk] ?? ''}`,
        ...(threes.length ? [`ข้อที่ได้ 3 คะแนน: ${threes.join(', ')}`] : []),
        `วัดเมื่อ ${fmtTime(a.recordDatetime)} · ผู้บันทึก ${a.actorName}`,
        ...(n.response ? [`แนวทาง: ${n.response}`] : []),
        'ดูรายละเอียดที่ Graphic sheet ในระบบสารสนเทศทางการพยาบาล',
    ];
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const color = RISK_COLOR[risk] ?? '#b91c1c';
    const text = (t: string, extra: Record<string, unknown> = {}) => ({ type: 'text', text: t, wrap: true, size: 'sm', color: '#374151', ...extra });

    return {
        cid: [cid],
        message_title: title,
        message_html: `<div>${lines.map((l, i) => i === 0 ? `<p><strong>${esc(l)}</strong></p>` : `<p>${esc(l)}</p>`).join('')}</div>`,
        message_text: lines.join('\n'),
        message_type: 'HPT',
        messages: [{
            type: 'flex',
            /* ข้อความบนหน้าจอล็อก — หอกับคะแนนพอ ไม่ใส่เตียง */
            altText: title,
            contents: {
                type: 'bubble',
                header: {
                    type: 'box', layout: 'vertical', paddingAll: '18px', backgroundColor: color,
                    contents: [
                        { type: 'text', text: HOSPITAL, weight: 'bold', size: 'md', color: '#ffffff' },
                        { type: 'text', text: 'แจ้งเตือน NEWS2 ถึงเกณฑ์', size: 'xs', color: '#ffffffcc', margin: 'xs' },
                    ],
                },
                body: {
                    type: 'box', layout: 'vertical', paddingAll: '18px', spacing: 'sm',
                    contents: [
                        { type: 'text', text: where, weight: 'bold', size: 'lg', wrap: true, color: '#111827' },
                        {
                            type: 'box', layout: 'baseline', margin: 'md', spacing: 'sm',
                            contents: [
                                { type: 'text', text: String(n.score), size: '3xl', weight: 'bold', color, flex: 0 },
                                { type: 'text', text: `คะแนน · ความเสี่ยง${RISK_TH[risk] ?? ''}`, size: 'sm', color: '#374151', wrap: true },
                            ],
                        },
                        ...(threes.length ? [text(`ข้อที่ได้ 3 คะแนน: ${threes.join(', ')}`, { color: '#b91c1c' })] : []),
                        text(`วัดเมื่อ ${fmtTime(a.recordDatetime)}`, { margin: 'md', color: '#6b7280', size: 'xs' }),
                        text(`ผู้บันทึก ${a.actorName}`, { color: '#6b7280', size: 'xs' }),
                        ...(n.response ? [text(n.response, { margin: 'md' })] : []),
                    ],
                },
                footer: {
                    type: 'box', layout: 'vertical', paddingAll: '14px',
                    contents: [text('ดูรายละเอียดที่ Graphic sheet ในระบบสารสนเทศทางการพยาบาล', { size: 'xs', color: '#6b7280' })],
                },
            },
        }],
    };
};

/** เรียกหลังบันทึกสัญญาณชีพสำเร็จ ไม่ต้อง await — จัดการ error เองทั้งหมด */
export const notifyNews2 = (a: News2AlertInput): void => {
    const mode = transport();
    if (mode === 'off' || !news2AlertDue(a.news2)) return;
    void (async () => {
        try {
            if (Date.now() - a.recordDatetime.getTime() > MAX_LATE_MIN * 60_000) return;
            if (await alreadyAlerted(a)) return;

            const [cids, bed] = await Promise.all([wardRecipients(a.wardCode, a.actorUserId), bedOf(a.an)]);
            if (cids.length === 0) {
                console.warn(`[NEWS2 alert] หอ ${a.wardCode} ไม่มีผู้รับ (ยังไม่ได้ตั้งค่าหอผู้ป่วยปฏิบัติงาน หรือไม่มีเลขบัตร)`);
                return;
            }

            if (mode === 'console') {
                console.info(`[NEWS2 alert · console · ไม่ได้ส่งจริง] หอ ${a.wardCode}${bed ? ` เตียง ${bed}` : ''} NEWS2 ${a.news2.score} → ${cids.length} คน`);
                return;
            }
            if (mode !== 'mophprompt') {
                console.error(`[NEWS2 alert] ไม่รู้จัก NEWS2_ALERT_TRANSPORT=${mode}`);
                return;
            }
            const missing = mophAlertMissingEnv();
            if (missing.length) {
                console.error(`[NEWS2 alert] ยังไม่ได้ตั้ง ${missing.join(' / ')} ใน .env`);
                return;
            }

            let sent = 0, notLinked = 0, failed = 0;
            for (let i = 0; i < cids.length; i += CONCURRENCY) {
                const results = await Promise.all(cids.slice(i, i + CONCURRENCY).map(cid => postMophAlert(buildPayload(cid, a, bed))));
                for (const r of results) {
                    if (r.ok) sent++;
                    else if (r.cidNotFound) notLinked++;
                    else failed++;
                }
            }
            /* นับอย่างเดียว ไม่ลงเลขบัตรหรือชื่อผู้รับ */
            console.info(`[NEWS2 alert] หอ ${a.wardCode} NEWS2 ${a.news2.score}: ส่งแล้ว ${sent} · ยังไม่ผูกหมอพร้อม ${notLinked} · ล้มเหลว ${failed}`);
        } catch (err) {
            console.error('[NEWS2 alert] ผิดพลาด:', (err as Error)?.message ?? err);
        }
    })();
};
