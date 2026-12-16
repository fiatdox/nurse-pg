import type { Context } from 'elysia';
import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { toLocalDate, shiftOfTime, resolveActor, type Actor } from '../utils/nursingRecord';
import {
    signValues, amendGuard, reasonOf, saveRevision, integrityMeta, fmtLocal,
    schemaNotReady, NOT_READY_PAPERLESS,
} from '../utils/recordIntegrity';

/**
 * แบบบันทึกที่ไม่ใช่การให้คะแนน — ส่งเวร (SBAR) · สอนผู้ป่วย · ผูกยึด · ดูแลพิเศษ · ทำแผล · จำหน่าย
 * เก็บในตาราง nursing_record_forms รายละเอียดใน data (jsonb)
 *
 * server คัดเฉพาะฟิลด์ที่ประกาศไว้ใน FORMS (ชนิด ความยาว ค่าที่ยอมรับ) ฟิลด์อื่นทิ้งไป
 * ผู้บันทึก/ผู้ลงนามมาจากบัญชีที่เข้าสู่ระบบ · เวรคำนวณจากเวลาเหตุการณ์
 */

type Row = Record<string, unknown>;

type Field =
    | { t: 'text'; max: number }
    /** ข้อความหรือรายการข้อความ (Select แบบเลือกได้หลายค่า) */
    | { t: 'tl'; max: number }
    | { t: 'list'; max: number; items: number }
    | { t: 'bool' }
    | { t: 'num'; min: number; max: number }
    | { t: 'dt' }
    | { t: 'enum'; values: string[] }
    /** แผนผังตำแหน่งแผลบนรูปร่างกาย (หมุด + เส้นรอบแผล) — ดู cleanWoundMap */
    | { t: 'woundmap' };

interface FormSpec {
    type: 'handover' | 'education' | 'restraint' | 'special_care' | 'wound_care' | 'discharge';
    title: string;
    /** ฟิลด์ในฟอร์มที่เป็นเวลาของเหตุการณ์ (→ record_datetime) */
    timeField: string;
    fields: Record<string, Field>;
    required: string[];
    /** หนึ่ง AN มีได้ใบเดียว */
    single?: boolean;
    /** ฟิลด์ที่ server เติมจากผู้บันทึก (ไม่รับจาก client) */
    actorField?: string;
}

const T = (max = 4000): Field => ({ t: 'text', max });
const TL = (max = 2000): Field => ({ t: 'tl', max });
const B: Field = { t: 'bool' };

export const FORMS: Record<string, FormSpec> = {
    handover: {
        type: 'handover', title: 'การส่งเวร', timeField: 'handover_datetime',
        fields: {
            shift_from: { t: 'enum', values: ['ดึก', 'เช้า', 'บ่าย'] }, shift_to: { t: 'enum', values: ['ดึก', 'เช้า', 'บ่าย'] },
            nurse_to: T(200),
            situation: T(), background: T(), assessment: T(), recommendation: T(),
            pending_orders: T(2000), pending_labs: T(2000), iv_fluid_status: T(1000), diet: T(500),
            activity: T(500), safety_concerns: T(2000), family_issues: T(2000),
        },
        required: ['situation'],
        actorField: 'nurse_from',
    },
    education: {
        type: 'education', title: 'การให้ความรู้', timeField: 'record_datetime',
        fields: {
            topic: T(300), category: T(100), target_audience: TL(300), teaching_method: TL(300),
            content_taught: T(), materials_used: TL(500), learner_response: T(2000),
            understanding_level: T(50), barriers: TL(1000), follow_up_plan: T(2000),
        },
        required: ['topic', 'category'],
    },
    restraint: {
        type: 'restraint', title: 'การผูกยึด', timeField: 'record_datetime',
        fields: {
            restraint_type: T(100), restraint_site: { t: 'list', max: 50, items: 10 }, indication: T(2000),
            physician_order: B, start_time: { t: 'dt' }, release_time: { t: 'dt' }, duration: T(50),
            circulation_check: B, skin_check: B, rom_exercise: B, repositioning: B, nutrition_hydration: B, toileting: B,
            patient_response: T(2000), complications: T(2000),
            status: { t: 'enum', values: ['active', 'released', 'discontinued'] },
        },
        required: ['restraint_type', 'indication', 'status'],
    },
    special_care: {
        type: 'special_care', title: 'การดูแลพิเศษ', timeField: 'record_datetime',
        fields: {
            care_type: T(100), care_detail: T(), procedure_done: T(), patient_response: T(2000),
            complications: T(2000), equipment_used: T(1000), next_plan: T(2000),
        },
        required: ['care_type'],
    },
    wound_care: {
        type: 'wound_care', title: 'การทำแผล', timeField: 'record_datetime',
        fields: {
            wound_type: TL(200), wound_location: TL(300), wound_size: T(100), wound_stage: T(50),
            wound_appearance: TL(300), exudate_type: TL(200), exudate_amount: T(100), surrounding_skin: TL(300),
            odor: T(100), pain_score: { t: 'num', min: 0, max: 10 }, cleansing_solution: TL(300),
            dressing_type: TL(300), procedure_detail: T(), wound_status: T(100), next_dressing: T(300),
            wound_map: { t: 'woundmap' },
        },
        required: ['wound_type', 'wound_location'],
    },
    discharge: {
        type: 'discharge', title: 'การจำหน่าย', timeField: 'record_datetime', single: true,
        fields: {
            discharge_datetime: { t: 'dt' },
            discharge_type: { t: 'enum', values: ['physician_order', 'against_advice', 'transfer', 'death', 'escape'] },
            discharge_condition: { t: 'enum', values: ['improved', 'recovered', 'unchanged', 'worse', 'death'] },
            vital_t: T(20), vital_p: T(20), vital_r: T(20), vital_bp: T(20), vital_o2sat: T(20),
            diagnosis_summary: T(), treatment_summary: T(), procedure_done: T(),
            medication_instructions: T(), diet_instructions: T(2000), activity_instructions: T(2000),
            wound_care_instructions: T(2000), warning_signs: T(2000), follow_up_appointment: T(1000),
            education_completed: B, medication_provided: B, documents_given: B, transportation_arranged: B, referral_arranged: B,
            discharged_with: T(100), caregiver_name: T(200), caregiver_phone: T(30), discharge_destination: T(200),
        },
        required: [],
    },
};

/** route ใช้ชื่อสั้นแบบเดิมของหน้าจอ */
export const FORM_ROUTES: Record<string, keyof typeof FORMS> = {
    handover: 'handover', education: 'education', restraint: 'restraint',
    special: 'special_care', 'wound-care': 'wound_care', discharge: 'discharge',
};

const empty = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

/**
 * แผนผังแผล: [{ no, view, x, y, path?, open?, body? }]
 *   view = มุมมองรูปร่างกาย (front/back/left/right) · x,y = พิกัดหมุดในระบบพิกัดของแบบจำลอง (กว้าง 200 สูง 480)
 *   path = เส้นรอบแผล [x1,y1,x2,y2,...] ในระบบพิกัดเดียวกัน · open = เส้นเปิด (เช่น แผลผ่าตัด)
 *   body = แบบจำลอง male/female/child (ไม่มี = ชาย)
 * เก็บเป็นตัวเลขล้วน ไม่เก็บรูปภาพ · ค่านอกกรอบ/ชนิดผิดถือว่าไม่ถูกต้อง ไม่เดาแก้ให้
 */
const MAP_VIEWS = ['front', 'back', 'left', 'right'];
/** แบบจำลองที่ใช้วาด (ชาย/หญิง/เด็ก) — พิกัดเป็นของแบบจำลอง จึงต้องเก็บไว้แสดงรูปให้ตรง */
const MAP_BODIES = ['male', 'female', 'child'];
const MAP_W = 200, MAP_H = 480;
export const cleanWoundMap = (key: string, v: unknown): unknown => {
    if (!Array.isArray(v)) return new Error(`${key} ต้องเป็นรายการ`);
    if (v.length > 12) return new Error(`${key} มีได้ไม่เกิน 12 แผล`);
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const inX = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= MAP_W;
    const inY = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= MAP_H;
    const out: Row[] = [];
    for (const m of v) {
        if (!m || typeof m !== 'object' || Array.isArray(m)) return new Error(`${key} รูปแบบไม่ถูกต้อง`);
        const { no, view, x, y, path, open, body } = m as Row;
        if (!Number.isInteger(no) || (no as number) < 1 || (no as number) > 99) return new Error(`${key}: เลขแผลไม่ถูกต้อง`);
        if (typeof view !== 'string' || !MAP_VIEWS.includes(view)) return new Error(`${key}: มุมมองไม่ถูกต้อง`);
        if (!inX(x) || !inY(y)) return new Error(`${key}: ตำแหน่งหมุดอยู่นอกรูป`);
        if (open !== undefined && open !== null && typeof open !== 'boolean') return new Error(`${key}: ชนิดเส้นไม่ถูกต้อง`);
        if (body !== undefined && body !== null && (typeof body !== 'string' || !MAP_BODIES.includes(body))) return new Error(`${key}: แบบจำลองไม่ถูกต้อง`);
        const mark: Row = { no, view, x: r1(x as number), y: r1(y as number) };
        if (body) mark.body = body;
        if (path !== undefined && path !== null) {
            /* วงรอบแผลต้องมีอย่างน้อย 3 จุด · เส้นเปิด (แผลผ่าตัด) 2 จุด */
            const minLen = open === true ? 4 : 6;
            if (!Array.isArray(path) || path.length % 2 !== 0 || path.length < minLen || path.length > 600) return new Error(`${key}: เส้นรอบแผลไม่ถูกต้อง`);
            if (open === true) mark.open = true;
            for (let i = 0; i < path.length; i += 2) {
                if (!inX(path[i]) || !inY(path[i + 1])) return new Error(`${key}: เส้นรอบแผลอยู่นอกรูป`);
            }
            mark.path = path.map(n => r1(n as number));
        }
        out.push(mark);
    }
    return out;
};

/** คืนค่าที่ผ่านการตรวจ หรือ Error ข้อความภาษาไทย */
const clean = (key: string, f: Field, v: unknown): unknown => {
    if (empty(v)) return f.t === 'bool' ? false : null;
    switch (f.t) {
        case 'text': return String(v).trim().slice(0, f.max);
        case 'tl':
            if (Array.isArray(v)) return v.map(x => String(x).trim().slice(0, 100)).filter(Boolean).slice(0, 20);
            return String(v).trim().slice(0, f.max);
        case 'list':
            if (!Array.isArray(v)) return new Error(`${key} ต้องเป็นรายการ`);
            return v.map(x => String(x).trim().slice(0, f.max)).filter(Boolean).slice(0, f.items);
        case 'bool': return v === true || v === 'true' || v === 1;
        case 'num': {
            const n = Number(v);
            if (!Number.isFinite(n) || n < f.min || n > f.max) return new Error(`${key} ต้องอยู่ระหว่าง ${f.min}-${f.max}`);
            return n;
        }
        case 'dt': {
            const d = toLocalDate(v);
            return d ? fmtLocal(d) : new Error(`${key} ไม่ใช่วันเวลาที่ถูกต้อง`);
        }
        case 'enum': {
            const s = String(v).trim();
            return f.values.includes(s) ? s : new Error(`${key} ไม่ถูกต้อง`);
        }
        case 'woundmap': return cleanWoundMap(key, v);
    }
};

const buildValues = (spec: FormSpec, p: Row) => {
    if (!String(p.ward_code ?? '').trim()) return 'กรุณาระบุ ward_code';
    const data: Row = {};
    for (const [k, f] of Object.entries(spec.fields)) {
        const v = clean(k, f, p[k]);
        if (v instanceof Error) return v.message;
        data[k] = v;
    }
    const missing = spec.required.filter(k => empty(data[k]));
    if (missing.length) return `กรุณากรอก: ${missing.join(', ')}`;
    const at = toLocalDate(p[spec.timeField]) ?? toLocalDate(p.record_datetime) ?? new Date();
    if (at.getTime() - Date.now() > 5 * 60 * 1000) return 'เวลาที่บันทึกต้องไม่เป็นเวลาในอนาคต';
    const s = (v: unknown, max: number) => { const x = String(v ?? '').trim(); return x ? x.slice(0, max) : null; };
    return {
        ward_code: String(p.ward_code).trim().slice(0, 20),
        ward_name: s(p.ward_name, 200),
        record_datetime: at,
        shift: shiftOfTime(at),
        data,
        staff_id: s(p.staff_id, 50),
    } as Row;
};

export const formContent = (an: unknown, type: unknown, v: Row) => ({
    an, type, record_datetime: fmtLocal(v.record_datetime), data: v.data ?? {},
});

const SELECT_COLS = nurse`
    id, an, ward_code, ward_name, form_type, TO_CHAR(record_datetime, 'YYYY-MM-DD HH24:MI:SS') AS record_datetime, shift, data, nurse_name,
    signed_by, signed_name, signed_position, TO_CHAR(signed_at, 'YYYY-MM-DD HH24:MI:SS') AS signed_at,
    content_hash, version, created_by, TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at,
    TO_CHAR(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at`;

const sanitizeDeep = (v: unknown): unknown =>
    typeof v === 'string' ? sanitizeHTML(v) : Array.isArray(v) ? v.map(sanitizeDeep) : v;

const toRecord = (spec: FormSpec, r: Row, username: string) => {
    const data = (r.data ?? {}) as Row;
    const out: Row = {
        id: Number(r.id), an: r.an, record_datetime: r.record_datetime, shift: r.shift, ward_code: r.ward_code,
        ward_name: sanitizeHTML(String(r.ward_name ?? '')) || null,
        updated_at: r.updated_at,
    };
    for (const [k, v] of Object.entries(data)) out[k] = sanitizeDeep(v);
    out[spec.timeField] = r.record_datetime;
    out.nurse_name = sanitizeHTML(String(r.signed_name ?? r.nurse_name ?? '')) || null;
    if (spec.actorField) out[spec.actorField] = out.nurse_name;
    return { ...out, ...integrityMeta(r, formContent(r.an, r.form_type, r), username) };
};

const fail = (set: Context['set'], status: number, message: string) => {
    set.status = status;
    return { success: false, message };
};
const serverError = (set: Context['set'], label: string, error: unknown) => {
    if (schemaNotReady(error)) { set.status = 503; return NOT_READY_PAPERLESS; }
    if ((error as { code?: string })?.code === '23505') { set.status = 409; return { success: false, message: 'ผู้ป่วยรายนี้มีบันทึกการจำหน่ายแล้ว กรุณาแก้รายการเดิม' }; }
    console.error(`${label} error:`, error);
    set.status = 500;
    return { success: false, message: 'Internal Server Error' };
};
const usernameOf = (user: unknown) => String((user as { username?: unknown } | null)?.username ?? '');

export const makeFormHandlers = (key: keyof typeof FORMS) => {
    const spec = FORMS[key];
    const TYPE = spec.type;

    const getActor = async (user: unknown, set: Context['set']): Promise<Actor | null> => {
        const actor = await resolveActor(user);
        if (!actor) set.status = 403;
        return actor;
    };
    const NO_ACTOR = { success: false, message: 'ไม่พบข้อมูลบุคลากรของบัญชีนี้ จึงลงนามบันทึกไม่ได้' };

    const getByAN = async ({ params, set, user }: Context & { user: unknown }) => {
        const an = String((params as { an: string }).an ?? '').trim();
        if (!an) return fail(set, 400, 'กรุณาระบุ an');
        try {
            const rows = await nurse`
                SELECT ${SELECT_COLS} FROM nursing_record_forms
                WHERE an = ${an} AND form_type = ${TYPE} AND is_deleted IS NOT TRUE
                ORDER BY record_datetime DESC, id DESC LIMIT 500`;
            const me = usernameOf(user);
            const data = rows.map(r => toRecord(spec, r as Row, me));
            /* ใบจำหน่ายมีใบเดียว หน้าจอรอรับเป็นออบเจกต์ (ยังไม่มี = null) */
            return { success: true, data: spec.single ? (data[0] ?? null) : data };
        } catch (error) {
            return serverError(set, `Get ${TYPE}`, error);
        }
    };

    const save = async ({ body, set, user }: Context & { user: unknown }) => {
        const p = (body ?? {}) as Row;
        const an = String(p.an ?? '').trim();
        if (!an || an.length > 20) return fail(set, 400, 'กรุณาระบุ an');
        const v = buildValues(spec, p);
        if (typeof v === 'string') return fail(set, 400, v);
        const actor = await getActor(user, set);
        if (!actor) return NO_ACTOR;
        try {
            const saved = await nurse`
                INSERT INTO nursing_record_forms ${nurse({
                    an, form_type: TYPE, ...v, data: nurse.json(v.data as never),
                    nurse_name: actor.fullname.slice(0, 200),
                    ...signValues(actor, formContent(an, TYPE, v)), version: 1,
                    created_at: new Date(), created_by: actor.username, updated_at: new Date(), updated_by: actor.username,
                })}
                RETURNING ${SELECT_COLS}`;
            return { success: true, message: 'บันทึกและลงนามเรียบร้อยแล้ว', data: toRecord(spec, saved[0] as Row, actor.username) };
        } catch (error) {
            return serverError(set, `Save ${TYPE}`, error);
        }
    };

    const update = async ({ params, body, set, user }: Context & { user: unknown }) => {
        const id = Number((params as { id: string }).id);
        if (!Number.isInteger(id) || id <= 0) return fail(set, 400, 'id ไม่ถูกต้อง');
        const p = (body ?? {}) as Row;
        const an = String(p.an ?? '').trim();
        if (!an) return fail(set, 400, 'กรุณาระบุ an');
        const v = buildValues(spec, p);
        if (typeof v === 'string') return fail(set, 400, v);
        const actor = await getActor(user, set);
        if (!actor) return NO_ACTOR;
        const reason = reasonOf(p);
        try {
            const result = await nurse.begin(async sql => {
                const cur = await sql`
                    SELECT * FROM nursing_record_forms
                    WHERE id = ${id} AND an = ${an} AND form_type = ${TYPE} AND is_deleted IS NOT TRUE
                    FOR UPDATE`;
                if (cur.length === 0) return { status: 404, body: { success: false, message: 'ไม่พบรายการที่ต้องการแก้ไข (อาจถูกลบไปแล้ว)' } };
                const guard = amendGuard(cur[0] as Row, actor, reason);
                if (guard) return { status: 423, body: guard };
                await saveRevision(sql, 'nursing_record_forms', cur[0] as Row, 'update', reason, actor);
                const saved = await sql`
                    UPDATE nursing_record_forms SET ${sql({
                        ...v, data: sql.json(v.data as never),
                        nurse_name: actor.fullname.slice(0, 200),
                        ...signValues(actor, formContent(an, TYPE, v)),
                        version: Number(cur[0].version ?? 1) + 1,
                        updated_at: new Date(), updated_by: actor.username,
                    })}
                    WHERE id = ${id}
                    RETURNING ${SELECT_COLS}`;
                return { status: 200, body: { success: true, message: 'แก้ไขและลงนามใหม่เรียบร้อยแล้ว', data: toRecord(spec, saved[0] as Row, actor.username) } };
            });
            set.status = result.status;
            return result.body;
        } catch (error) {
            return serverError(set, `Update ${TYPE}`, error);
        }
    };

    const remove = async ({ params, body, query, set, user }: Context & { user: unknown }) => {
        const id = Number((params as { id: string }).id);
        if (!Number.isInteger(id) || id <= 0) return fail(set, 400, 'id ไม่ถูกต้อง');
        const actor = await getActor(user, set);
        if (!actor) return NO_ACTOR;
        const reason = reasonOf({ amend_reason: (body as Row | undefined)?.amend_reason ?? (query as Row | undefined)?.amend_reason });
        try {
            const result = await nurse.begin(async sql => {
                const cur = await sql`
                    SELECT * FROM nursing_record_forms
                    WHERE id = ${id} AND form_type = ${TYPE} AND is_deleted IS NOT TRUE
                    FOR UPDATE`;
                if (cur.length === 0) return { status: 404, body: { success: false, message: 'ไม่พบรายการที่ต้องการลบ' } };
                const guard = amendGuard(cur[0] as Row, actor, reason);
                if (guard) return { status: 423, body: guard };
                await saveRevision(sql, 'nursing_record_forms', cur[0] as Row, 'delete', reason, actor);
                await sql`
                    UPDATE nursing_record_forms SET is_deleted = TRUE, updated_at = ${new Date()}, updated_by = ${actor.username}
                    WHERE id = ${id}`;
                return { status: 200, body: { success: true, message: 'ลบรายการเรียบร้อยแล้ว (เก็บฉบับเดิมไว้ในประวัติ)' } };
            });
            set.status = result.status;
            return result.body;
        } catch (error) {
            return serverError(set, `Delete ${TYPE}`, error);
        }
    };

    return { getByAN, save, update, remove };
};
