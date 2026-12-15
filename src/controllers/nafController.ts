import type { Context } from 'elysia';
import { nurse } from '../db';
import { registerBodyOf, hisBodyOf } from '../utils/bodyMeasure';
import { screenOf } from '../utils/nutritionScreen';
import { resolveActor, toLocalDate } from '../utils/nursingRecord';
import { fmtLocal } from '../utils/recordIntegrity';
import {
    computeNaf, INFO_SOURCES, HEIGHT_METHODS, NAF_MAX_ROUNDS, NAF_SINGLE, NAF_MULTI, type NafInput,
} from '../utils/naf';

/**
 * แบบประเมินภาวะโภชนาการ NAF (SD-IM-003.080) — 3 ครั้งต่อ 1 admit (AN)
 *
 * - คะแนนรายข้อ คะแนนรวม และระดับ A/B/C คิดที่ server จากคำตอบ (utils/naf.ts) ไม่เชื่อคะแนนที่ส่งมา
 * - ครั้งที่ (round) server เลือกให้เป็นครั้งที่ว่างน้อยสุด ครบ 3 ครั้งแล้วเพิ่มไม่ได้ ต้องแก้ใบเดิม
 * - ผู้ประเมินมาจากบัญชีที่เข้าสู่ระบบ ไม่ใช่ชื่อที่ส่งมา
 * - ลบ = ทำเครื่องหมาย พร้อมเหตุผล ไม่ลบแถว
 */

type Row = Record<string, unknown>;

const NOT_READY = { success: false, ready: false, message: 'ฐานข้อมูลยังไม่พร้อม (ต้องรัน sql/2026-12-09_nutrition_naf.sql)' };
const notReady = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code));

const fail = (set: Context['set'], status: number, message: string) => {
    set.status = status;
    return { success: false, message };
};
const serverError = (set: Context['set'], label: string, error: unknown) => {
    if (notReady(error)) { set.status = 503; return NOT_READY; }
    console.error(`NAF ${label} error:`, error);
    set.status = 500;
    return { success: false, message: 'Internal Server Error' };
};

const text = (v: unknown, max: number) => {
    const s = String(v ?? '').trim();
    return s ? s.slice(0, max) : null;
};
const num = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
};
const strList = (v: unknown): string[] =>
    Array.isArray(v) ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))].slice(0, 30) : [];

const COLS = nurse`
    id, an, hn, ward_code, ward_name, round, assess_datetime, info_source, info_source_other, initial_diagnosis,
    height_method, height_cm::float8 AS height_cm, weight_kg::float8 AS weight_kg, bmi::float8 AS bmi,
    albumin_gdl::float8 AS albumin_gdl, tlc, answers, items, total_score, naf_level, note,
    nurse_name, created_at, created_by, updated_at, updated_by`;

const present = (r: Row) => ({
    ...r,
    assess_datetime: fmtLocal(r.assess_datetime),
    created_at: fmtLocal(r.created_at),
    updated_at: fmtLocal(r.updated_at),
});

/** ตรวจค่าจากฟอร์ม คืน string = ข้อความผิดพลาด (400) */
const buildValues = (p: Row): Row | string => {
    const ward = text(p.ward_code, 20);
    if (!ward) return 'กรุณาระบุหอผู้ป่วย (ward_code)';

    const at = toLocalDate(p.assess_datetime) ?? new Date();
    if (at.getTime() - Date.now() > 5 * 60 * 1000) return 'เวลาที่ประเมินต้องไม่เป็นเวลาในอนาคต';

    const infoSource = text(p.info_source, 20);
    if (infoSource && !INFO_SOURCES.some(o => o.value === infoSource)) return 'ข้อมูลจาก: ตัวเลือกไม่ถูกต้อง';
    const heightMethod = text(p.height_method, 20);
    if (heightMethod && !HEIGHT_METHODS.some(o => o.value === heightMethod)) return 'วิธีวัดส่วนสูง: ตัวเลือกไม่ถูกต้อง';

    const height = num(p.height_cm), weight = num(p.weight_kg), albumin = num(p.albumin_gdl), tlc = num(p.tlc);
    if (Number.isNaN(height) || (height !== null && (height < 30 || height > 250))) return 'ส่วนสูงต้องอยู่ระหว่าง 30–250 ซม.';
    if (Number.isNaN(weight) || (weight !== null && (weight < 0.5 || weight > 400))) return 'น้ำหนักต้องอยู่ระหว่าง 0.5–400 กก.';
    if (Number.isNaN(albumin) || (albumin !== null && (albumin < 0 || albumin > 9.9))) return 'Albumin ต้องอยู่ระหว่าง 0–9.9 g/dl';
    if (Number.isNaN(tlc) || (tlc !== null && (tlc < 0 || tlc > 100000 || !Number.isInteger(tlc)))) return 'TLC ต้องเป็นจำนวนเต็ม 0–100,000 cells/mm³';

    const answers: NafInput & Row = {
        weight_method: text(p.weight_method, 20),
        swallow: strList(p.swallow), gi: strList(p.gi), eating: strList(p.eating),
        diseases: strList(p.diseases),
        disease_other_3: text(p.disease_other_3, 200),
        disease_other_6: text(p.disease_other_6, 200),
    };
    for (const k of Object.keys(NAF_SINGLE)) if (k !== 'weight_method') answers[k] = text(p[k], 20);
    for (const k of Object.keys(NAF_MULTI)) answers[k] = strList(p[k]);
    if (!answers.diseases!.includes('other_3')) answers.disease_other_3 = null;
    if (!answers.diseases!.includes('other_6')) answers.disease_other_6 = null;

    /* ชั่งไม่ได้ = ไม่มีน้ำหนัก (กันค่าค้างจากที่พิมพ์ไว้ก่อนเปลี่ยนตัวเลือก) */
    const unable = answers.weight_method === 'unable';
    const r = computeNaf({
        ...answers,
        height_cm: height, weight_kg: unable ? null : weight,
        albumin_gdl: unable ? albumin : null, tlc: unable ? tlc : null,
    });
    if (r.errors.length) return r.errors[0];

    return {
        ward_code: ward,
        ward_name: text(p.ward_name, 200),
        hn: text(p.hn, 20),
        assess_datetime: at,
        info_source: infoSource,
        info_source_other: infoSource === 'other' ? text(p.info_source_other, 200) : null,
        initial_diagnosis: text(p.initial_diagnosis, 2000),
        height_method: heightMethod,
        height_cm: height,
        weight_kg: unable ? null : weight,
        bmi: r.bmi,
        /* ผล lab ที่กรอกไว้เก็บเสมอ แต่คิดคะแนนเฉพาะตอน "ชั่งไม่ได้" (computeNaf ด้านบน) */
        albumin_gdl: albumin,
        tlc,
        answers,
        items: r.items,
        total_score: r.total,
        naf_level: r.level,
        note: text(p.note, 2000),
    };
};

const actorOf = async (user: unknown, set: Context['set']) => {
    const actor = await resolveActor(user);
    if (!actor) { set.status = 403; return null; }
    return actor;
};

/** สรุปรายผู้ป่วยสำหรับหน้าทะเบียน: ครั้งที่ประเมินแล้วของแต่ละ AN */
export const getNafSummary = async ({ body, set }: Context) => {
    const ans = strList((body as Row | undefined)?.ans).filter(a => a.length <= 20).slice(0, 500);
    if (!ans.length) return { success: true, ready: true, data: {} };
    try {
        const rows = await nurse`
            SELECT id, an, round, assess_datetime, total_score, naf_level, nurse_name
            FROM nutrition_naf_assessments
            WHERE an IN ${nurse(ans)} AND is_deleted IS NOT TRUE
            ORDER BY an, round`;
        const data: Record<string, Row[]> = {};
        for (const r of rows) (data[String(r.an)] ??= []).push({ ...r, assess_datetime: fmtLocal(r.assess_datetime) });
        return { success: true, ready: true, data };
    } catch (error) {
        if (notReady(error)) return { ...NOT_READY, data: {} };
        return serverError(set, 'summary', error);
    }
};

export const getNafByAN = async ({ params, set }: Context) => {
    const an = String((params as { an?: string }).an ?? '').trim();
    if (!an || an.length > 20) return fail(set, 400, 'กรุณาระบุ AN');
    try {
        const rows = await nurse`
            SELECT ${COLS} FROM nutrition_naf_assessments
            WHERE an = ${an} AND is_deleted IS NOT TRUE
            ORDER BY round`;
        return { success: true, data: rows.map(r => present(r as Row)) };
    } catch (error) {
        return serverError(set, 'get', error);
    }
};

export const createNaf = async ({ body, set, user }: Context & { user: unknown }) => {
    const p = (body ?? {}) as Row;
    const an = text(p.an, 20);
    if (!an) return fail(set, 400, 'กรุณาระบุ AN');
    const v = buildValues(p);
    if (typeof v === 'string') return fail(set, 400, v);
    const actor = await actorOf(user, set);
    if (!actor) return { success: false, message: 'ไม่พบข้อมูลบุคลากรของบัญชีนี้ จึงบันทึกไม่ได้' };
    try {
        const result = await nurse.begin(async sql => {
            /* ล็อกตาม AN กันกดบันทึกพร้อมกันสองเครื่องแล้วได้ครั้งที่ซ้ำ */
            await sql`SELECT pg_advisory_xact_lock(hashtext(${'naf:' + an}))`;
            const used = await sql`
                SELECT round FROM nutrition_naf_assessments WHERE an = ${an} AND is_deleted IS NOT TRUE`;
            const taken = new Set(used.map(r => Number(r.round)));
            const round = [1, 2, 3].find(n => !taken.has(n));
            if (!round) return { status: 409, body: { success: false, message: `ประเมินครบ ${NAF_MAX_ROUNDS} ครั้งแล้ว แก้ไขใบเดิมแทน` } };
            const now = new Date();
            const saved = await sql`
                INSERT INTO nutrition_naf_assessments ${sql({
                    an, round, ...v,
                    answers: sql.json(v.answers as never), items: sql.json(v.items as never),
                    staff_id: actor.userId.slice(0, 50) || null, nurse_name: actor.fullname.slice(0, 200),
                    created_at: now, created_by: actor.username, updated_at: now, updated_by: actor.username,
                })}
                RETURNING ${COLS}`;
            return { status: 200, body: { success: true, message: `บันทึกการประเมินครั้งที่ ${round} แล้ว`, data: present(saved[0] as Row) } };
        });
        set.status = result.status;
        return result.body;
    } catch (error) {
        if (String((error as { code?: string })?.code) === '23505') return fail(set, 409, 'มีการบันทึกครั้งนี้จากเครื่องอื่นพร้อมกัน กรุณาโหลดใหม่');
        return serverError(set, 'create', error);
    }
};

export const updateNaf = async ({ params, body, set, user }: Context & { user: unknown }) => {
    const id = Number((params as { id?: string }).id);
    if (!Number.isInteger(id) || id <= 0) return fail(set, 400, 'id ไม่ถูกต้อง');
    const p = (body ?? {}) as Row;
    const an = text(p.an, 20);
    if (!an) return fail(set, 400, 'กรุณาระบุ AN');
    const v = buildValues(p);
    if (typeof v === 'string') return fail(set, 400, v);
    const actor = await actorOf(user, set);
    if (!actor) return { success: false, message: 'ไม่พบข้อมูลบุคลากรของบัญชีนี้ จึงบันทึกไม่ได้' };
    try {
        const saved = await nurse`
            UPDATE nutrition_naf_assessments SET ${nurse({
                ...v,
                answers: nurse.json(v.answers as never), items: nurse.json(v.items as never),
                staff_id: actor.userId.slice(0, 50) || null, nurse_name: actor.fullname.slice(0, 200),
                updated_at: new Date(), updated_by: actor.username,
            })}
            WHERE id = ${id} AND an = ${an} AND is_deleted IS NOT TRUE
            RETURNING ${COLS}`;
        if (!saved.length) return fail(set, 404, 'ไม่พบรายการที่ต้องการแก้ไข (อาจถูกลบไปแล้ว)');
        return { success: true, message: `แก้ไขการประเมินครั้งที่ ${saved[0].round} แล้ว`, data: present(saved[0] as Row) };
    } catch (error) {
        return serverError(set, 'update', error);
    }
};

export const deleteNaf = async ({ params, body, set, user }: Context & { user: unknown }) => {
    const id = Number((params as { id?: string }).id);
    if (!Number.isInteger(id) || id <= 0) return fail(set, 400, 'id ไม่ถูกต้อง');
    const reason = text((body as Row | undefined)?.reason, 500);
    if (!reason) return fail(set, 400, 'กรุณาระบุเหตุผลที่ลบ');
    const actor = await actorOf(user, set);
    if (!actor) return { success: false, message: 'ไม่พบข้อมูลบุคลากรของบัญชีนี้' };
    try {
        const r = await nurse`
            UPDATE nutrition_naf_assessments
            SET is_deleted = TRUE, deleted_reason = ${reason}, updated_at = ${new Date()}, updated_by = ${actor.username}
            WHERE id = ${id} AND is_deleted IS NOT TRUE
            RETURNING round`;
        if (!r.length) return fail(set, 404, 'ไม่พบรายการที่ต้องการลบ');
        return { success: true, message: `ลบการประเมินครั้งที่ ${r[0].round} แล้ว` };
    } catch (error) {
        return serverError(set, 'delete', error);
    }
};

/**
 * น้ำหนัก ส่วนสูง BMI ไว้เติมในฟอร์ม NAF
 * - register: ที่พยาบาลลงตอนรับเข้า (หน้า /ipd/register) — ใช้ก่อน
 * - his: ซักประวัติใน HIS (opdscreen ของ visit ที่ผูกกับ AN)
 * - screen: คัดกรองภาวะโภชนาการตอนรับเข้า (แสดงให้ทราบในการประเมินครั้งที่ 1)
 * ฟิลด์ระดับบนสุด (weight_kg / height_cm / bmi / vstdate) คงไว้เป็นค่าจาก HIS ให้หน้าจอรุ่นเดิมใช้ได้
 */
export const getNafHisVitals = async ({ params, set }: Context) => {
    const an = String((params as { an?: string }).an ?? '').trim();
    if (!an || an.length > 20) return fail(set, 400, 'กรุณาระบุ AN');
    const [reg, hisVal, scr] = await Promise.allSettled([registerBodyOf(an), hisBodyOf(an), screenOf(an)]);
    if (scr.status === 'rejected') console.error('NAF admission screen error:', scr.reason);
    if (reg.status === 'rejected') console.error('NAF register body error:', reg.reason);
    if (hisVal.status === 'rejected') console.error('NAF HIS vitals error:', hisVal.reason);
    if (reg.status === 'rejected' && hisVal.status === 'rejected') {
        set.status = 502;
        return { success: false, message: 'ดึงน้ำหนัก/ส่วนสูงไม่สำเร็จ' };
    }
    const h = hisVal.status === 'fulfilled' ? hisVal.value : null;
    return {
        success: true,
        data: {
            weight_kg: h?.weight_kg ?? null, height_cm: h?.height_cm ?? null, bmi: h?.bmi ?? null, vstdate: h?.vstdate ?? null,
            his: h,
            register: reg.status === 'fulfilled' ? reg.value : null,
            screen: scr.status === 'fulfilled' ? scr.value : null,
        },
    };
};
