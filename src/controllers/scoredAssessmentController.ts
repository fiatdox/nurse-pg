import type { Context } from 'elysia';
import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { toLocalDate, shiftOfTime, resolveActor, type Actor } from '../utils/nursingRecord';
import {
    signValues, amendGuard, reasonOf, saveRevision, integrityMeta, fmtLocal,
    schemaNotReady, NOT_READY_PAPERLESS,
} from '../utils/recordIntegrity';

/**
 * แบบประเมินที่ให้คะแนน: Braden · GCS · Mental health (ST-5 / 2Q / 9Q)
 * เก็บในตารางรวม nursing_assessments (Fall risk มี controller ของตัวเองเพราะจำกัดวันละครั้ง)
 *
 * - คะแนนรวมและระดับคำนวณที่ server จากคะแนนรายข้อ ไม่เชื่อค่าที่ส่งมา
 * - ผู้ประเมิน/ผู้ลงนามมาจากบัญชีที่เข้าสู่ระบบ ไม่ใช่ nurse_name ที่ส่งมา
 * - เวรคำนวณจากเวลาที่ประเมิน
 * - ประเมินได้หลายครั้งต่อวัน (Braden ทุกเวรหรือวันละครั้งตามนโยบายหอ ระบบไม่บังคับ)
 */

type Row = Record<string, unknown>;
type ItemSpec = Record<string, number[]>;

interface ScoredType {
    type: 'braden' | 'gcs' | 'mental_health';
    title: string;
    /** คีย์ในฟอร์ม → คีย์ใน items พร้อมค่าที่ยอมรับ (ขึ้นกับ payload สำหรับ mental health) */
    items: (p: Row) => ItemSpec | string;
    level: (total: number, p: Row) => string;
    /** ข้อมูลที่ไม่ใช่คะแนน เก็บใน details */
    details: (p: Row) => Row | string;
    /** คอลัมน์ข้อความ: ชื่อฟิลด์ในฟอร์ม → interventions / note */
    interventionsField?: string;
    noteField?: string;
    /** แปลงแถวเป็นรูปแบบที่หน้าจอใช้ (นอกเหนือจากฟิลด์ร่วม) */
    present: (items: Row, details: Row, row: Row) => Row;
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const text = (v: unknown, max: number) => {
    const s = String(v ?? '').trim();
    return s ? s.slice(0, max) : null;
};

const BRADEN: ItemSpec = {
    sensory_perception: range(1, 4), moisture: range(1, 4), activity: range(1, 4),
    mobility: range(1, 4), nutrition: range(1, 4), friction_shear: range(1, 3),
};
const GCS: ItemSpec = { eye_opening: range(1, 4), verbal_response: range(1, 5), motor_response: range(1, 6) };
const PUPIL_SIZES = ['1 mm', '2 mm', '3 mm', '4 mm', '5 mm', '6 mm', '7 mm', '8 mm', 'Pinpoint'];
const PUPIL_REACTIONS = ['brisk', 'sluggish', 'fixed'];
const MH_TOOLS: Record<string, { n: number; values: number[] }> = {
    'ST-5': { n: 5, values: [0, 1] },
    '2Q': { n: 2, values: [0, 1] },
    '9Q': { n: 9, values: [0, 1, 2, 3] },
};

/** ประเภทผู้ป่วย (ตามแบบฟอร์ม PI ของโรงพยาบาล) */
const PATIENT_TYPES = ['OBS', 'GYNE', 'MED', 'ONCO', 'GEN SURG', 'URO', 'ORTHO', 'PLASTIC', 'NEURO', 'EYE', 'ENT', 'PED', 'OTHER'];
/** Stage แผลกดทับ: U = Unstageable · D = Deep Tissue Pressure Injury */
const PI_STAGES: Record<string, string> = { '1': 'Stage 1', '2': 'Stage 2', '3': 'Stage 3', '4': 'Stage 4', U: 'Unstageable', D: 'DTPI' };

/**
 * ระดับ Alert ของ Braden — คะแนนร่วมกับแผลที่พบ
 * แดง: ≤9 หรือแผล Stage 2–4 / Unstageable / DTPI · ส้ม: 10–12 หรือแผล Stage 1 · เหลือง 13–14 · ฟ้า 15–18 · เขียว ≥19
 */
export const bradenAlert = (total: number, stage: string | null) => {
    if (total <= 9 || (stage && stage !== '1')) return 'RED';
    if (total <= 12 || stage === '1') return 'ORANGE';
    if (total <= 14) return 'YELLOW';
    if (total <= 18) return 'BLUE';
    return 'GREEN';
};

const oneOf = (v: unknown, list: string[], label: string): string | null | Error => {
    const s = String(v ?? '').trim();
    if (!s) return null;
    return list.includes(s) ? s : new Error(`${label} ไม่ถูกต้อง`);
};

export const SCORED: Record<string, ScoredType> = {
    braden: {
        type: 'braden', title: 'Braden Scale',
        items: () => BRADEN,
        level: t => (t <= 9 ? 'very_high' : t <= 12 ? 'high' : t <= 14 ? 'moderate' : t <= 18 ? 'mild' : 'no_risk'),
        details: p => {
            const patientType = oneOf(p.patient_type, PATIENT_TYPES, 'ประเภทผู้ป่วย');
            if (patientType instanceof Error) return patientType.message;
            const found = p.pi_found === true || p.pi_found === 'yes';
            const stage = found ? oneOf(p.pi_stage, Object.keys(PI_STAGES), 'Stage ของแผลกดทับ') : null;
            if (stage instanceof Error) return stage.message;
            if (found && !stage) return 'พบแผลกดทับ กรุณาเลือก Stage';
            const total = Object.keys(BRADEN).reduce((sum, k) => sum + (Number(p[k]) || 0), 0);
            return {
                patient_type: patientType,
                pi_found: found,
                pi_stage: stage,
                pi_location: found ? text(p.pi_location, 200) : null,
                risk_other: text(p.risk_other, 500),
                alert_level: bradenAlert(total, stage),
            };
        },
        interventionsField: 'interventions',
        present: (items, details) => {
            const total = Object.keys(BRADEN).reduce((sum, k) => sum + Number(items[k] ?? 0), 0);
            const stage = typeof details.pi_stage === 'string' ? details.pi_stage : null;
            const str = (v: unknown) => (typeof v === 'string' ? sanitizeHTML(v) : null);
            return {
                ...Object.fromEntries(Object.keys(BRADEN).map(k => [k, Number(items[k] ?? 0)])),
                patient_type: str(details.patient_type),
                pi_found: details.pi_found === true,
                pi_stage: stage,
                pi_location: str(details.pi_location),
                risk_other: str(details.risk_other),
                /* ใบเก่าก่อนมีระดับ Alert ไม่มีค่าเก็บไว้ — คิดจากคะแนนแทน */
                alert_level: typeof details.alert_level === 'string' ? details.alert_level : bradenAlert(total, stage),
            };
        },
    },
    gcs: {
        type: 'gcs', title: 'GCS',
        items: () => GCS,
        level: t => (t <= 3 ? 'coma_deep' : t <= 8 ? 'severe' : t <= 12 ? 'moderate' : 'mild'),
        details: p => {
            const out: Row = {};
            for (const [k, list, label] of [
                ['pupil_left', PUPIL_SIZES, 'ขนาดรูม่านตาซ้าย'], ['pupil_right', PUPIL_SIZES, 'ขนาดรูม่านตาขวา'],
                ['pupil_reaction_left', PUPIL_REACTIONS, 'ปฏิกิริยารูม่านตาซ้าย'], ['pupil_reaction_right', PUPIL_REACTIONS, 'ปฏิกิริยารูม่านตาขวา'],
            ] as const) {
                const v = oneOf(p[k], [...list], label);
                if (v instanceof Error) return v.message;
                out[k] = v;
            }
            return out;
        },
        noteField: 'additional_notes',
        present: (items, details, row) => ({
            ...Object.fromEntries(Object.keys(GCS).map(k => [k, Number(items[k] ?? 0)])),
            level: row.risk_level,
            pupil_left: details.pupil_left ?? null, pupil_right: details.pupil_right ?? null,
            pupil_reaction_left: details.pupil_reaction_left ?? null, pupil_reaction_right: details.pupil_reaction_right ?? null,
            additional_notes: typeof row.note === 'string' ? sanitizeHTML(row.note) : null,
        }),
    },
    mental_health: {
        type: 'mental_health', title: 'สุขภาพจิต',
        items: p => {
            const tool = MH_TOOLS[String(p.assessment_tool ?? '')];
            if (!tool) return 'เครื่องมือประเมินต้องเป็น ST-5, 2Q หรือ 9Q';
            return Object.fromEntries(range(1, tool.n).map(i => [`q${i}`, tool.values]));
        },
        level: (t, p) => {
            const tool = String(p.assessment_tool);
            if (tool === 'ST-5') return t === 0 ? 'no_risk' : t <= 2 ? 'low' : t <= 4 ? 'moderate' : 'high';
            if (tool === '2Q') return t >= 1 ? 'positive' : 'negative';
            return t <= 6 ? 'no_depression' : t <= 12 ? 'mild' : t <= 18 ? 'moderate' : 'severe';
        },
        details: p => ({
            assessment_tool: String(p.assessment_tool),
            mood: text(p.mood, 200), sleep_pattern: text(p.sleep_pattern, 500), appetite: text(p.appetite, 500),
            social_interaction: text(p.social_interaction, 500), referral: text(p.referral, 1000),
        }),
        interventionsField: 'interventions',
        present: (items, details) => ({
            ...Object.fromEntries(range(1, 9).map(i => [`q${i}_score`, items[`q${i}`] === undefined ? null : Number(items[`q${i}`])])),
            assessment_tool: details.assessment_tool ?? null,
            mood: details.mood ?? null, sleep_pattern: details.sleep_pattern ?? null, appetite: details.appetite ?? null,
            social_interaction: details.social_interaction ?? null, referral: details.referral ?? null,
        }),
    },
};

/** คีย์ในฟอร์มของ mental health คือ q1_score… ส่วนอื่นตรงกับคีย์ใน items */
const formKey = (type: string, k: string) => (type === 'mental_health' ? `${k}_score` : k);

const SELECT_COLS = nurse`
    id, an, ward_code, assessment_type, TO_CHAR(record_datetime, 'YYYY-MM-DD HH24:MI:SS') AS record_datetime, shift,
    items, total_score, risk_level, interventions, details, note, nurse_name,
    signed_by, signed_name, signed_position, TO_CHAR(signed_at, 'YYYY-MM-DD HH24:MI:SS') AS signed_at,
    content_hash, version, created_by, TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at,
    TO_CHAR(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at`;

/** เนื้อหาที่ลงนาม — ต้องได้ค่าเดียวกันทั้งตอนบันทึก (values) และตอนอ่านกลับ (แถวจากฐานข้อมูล) */
export const assessmentContent = (an: unknown, type: unknown, v: Row) => ({
    an, type, record_datetime: fmtLocal(v.record_datetime), items: v.items ?? {}, details: v.details ?? {},
    total_score: v.total_score === null || v.total_score === undefined ? null : Number(v.total_score),
    risk_level: v.risk_level ?? null, interventions: v.interventions ?? null, note: v.note ?? null,
});

const toRecord = (cfg: ScoredType, r: Row, username: string) => {
    const items = (r.items ?? {}) as Row;
    const details = (r.details ?? {}) as Row;
    return {
        id: Number(r.id), an: r.an, record_datetime: r.record_datetime, shift: r.shift,
        total_score: r.total_score, risk_level: r.risk_level,
        interventions: typeof r.interventions === 'string' ? sanitizeHTML(r.interventions) : null,
        nurse_name: typeof (r.signed_name ?? r.nurse_name) === 'string' ? sanitizeHTML(String(r.signed_name ?? r.nurse_name)) : null,
        ward_code: r.ward_code, updated_at: r.updated_at,
        ...cfg.present(items, details, r),
        ...integrityMeta(r, assessmentContent(r.an, r.assessment_type, r), username),
    };
};

/** ตรวจค่าจากฟอร์ม คืน string = ข้อความผิดพลาด (400) */
const buildValues = (cfg: ScoredType, p: Row) => {
    if (!String(p.ward_code ?? '').trim()) return 'กรุณาระบุ ward_code';
    const spec = cfg.items(p);
    if (typeof spec === 'string') return spec;
    const items: Record<string, number> = {};
    let total = 0;
    for (const [k, allowed] of Object.entries(spec)) {
        const raw = p[formKey(cfg.type, k)];
        const n = Number(raw);
        if (raw === null || raw === undefined || raw === '' || !allowed.includes(n)) {
            return `ต้องตอบ ${cfg.title} ให้ครบทุกข้อ ด้วยคะแนนที่กำหนด`;
        }
        items[k] = n;
        total += n;
    }
    const details = cfg.details(p);
    if (typeof details === 'string') return details;
    const at = toLocalDate(p.record_datetime) ?? new Date();
    if (at.getTime() - Date.now() > 5 * 60 * 1000) return 'เวลาที่ประเมินต้องไม่เป็นเวลาในอนาคต';
    return {
        ward_code: String(p.ward_code).trim().slice(0, 20),
        ward_name: text(p.ward_name, 200),
        record_datetime: at,
        shift: shiftOfTime(at),
        items,
        total_score: total,
        risk_level: cfg.level(total, p),
        interventions: cfg.interventionsField ? text(p[cfg.interventionsField], 4000) : null,
        details,
        note: cfg.noteField ? text(p[cfg.noteField], 4000) : null,
        staff_id: text(p.staff_id, 50),
    } as Row;
};

const fail = (set: Context['set'], status: number, message: string) => {
    set.status = status;
    return { success: false, message };
};

const serverError = (set: Context['set'], label: string, error: unknown) => {
    if (schemaNotReady(error)) { set.status = 503; return NOT_READY_PAPERLESS; }
    console.error(`${label} error:`, error);
    set.status = 500;
    return { success: false, message: 'Internal Server Error' };
};

const actorOr403 = async (user: unknown, set: Context['set']): Promise<Actor | { success: false; message: string }> => {
    const actor = await resolveActor(user);
    if (!actor) { set.status = 403; return { success: false, message: 'ไม่พบข้อมูลบุคลากรของบัญชีนี้ จึงลงนามบันทึกไม่ได้' }; }
    return actor;
};
const isActor = (a: unknown): a is Actor => !!a && typeof (a as Actor).username === 'string';

const usernameOf = (user: unknown) => String((user as { username?: unknown } | null)?.username ?? '');

export const makeScoredHandlers = (key: keyof typeof SCORED) => {
    const cfg = SCORED[key];
    const TYPE = cfg.type;

    const getByAN = async ({ params, set, user }: Context & { user: unknown }) => {
        const an = String((params as { an: string }).an ?? '').trim();
        if (!an) return fail(set, 400, 'กรุณาระบุ an');
        try {
            const rows = await nurse`
                SELECT ${SELECT_COLS} FROM nursing_assessments
                WHERE an = ${an} AND assessment_type = ${TYPE} AND is_deleted IS NOT TRUE
                ORDER BY record_datetime DESC, id DESC LIMIT 500`;
            const me = usernameOf(user);
            return { success: true, data: rows.map(r => toRecord(cfg, r as Row, me)) };
        } catch (error) {
            return serverError(set, `Get ${TYPE}`, error);
        }
    };

    const save = async ({ body, set, user }: Context & { user: unknown }) => {
        const p = (body ?? {}) as Row;
        const an = String(p.an ?? '').trim();
        if (!an || an.length > 20) return fail(set, 400, 'กรุณาระบุ an');
        const v = buildValues(cfg, p);
        if (typeof v === 'string') return fail(set, 400, v);
        const actor = await actorOr403(user, set);
        if (!isActor(actor)) return actor;
        try {
            const content = assessmentContent(an, TYPE, v);
            const saved = await nurse`
                INSERT INTO nursing_assessments ${nurse({
                    an, assessment_type: TYPE, ...v,
                    items: nurse.json(v.items as never), details: nurse.json(v.details as never),
                    nurse_name: actor.fullname.slice(0, 200),
                    ...signValues(actor, content), version: 1,
                    created_at: new Date(), created_by: actor.username, updated_at: new Date(), updated_by: actor.username,
                })}
                RETURNING ${SELECT_COLS}`;
            return { success: true, message: 'บันทึกและลงนามเรียบร้อยแล้ว', data: toRecord(cfg, saved[0] as Row, actor.username) };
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
        const v = buildValues(cfg, p);
        if (typeof v === 'string') return fail(set, 400, v);
        const actor = await actorOr403(user, set);
        if (!isActor(actor)) return actor;
        const reason = reasonOf(p);
        try {
            const result = await nurse.begin(async sql => {
                const cur = await sql`
                    SELECT * FROM nursing_assessments
                    WHERE id = ${id} AND an = ${an} AND assessment_type = ${TYPE} AND is_deleted IS NOT TRUE
                    FOR UPDATE`;
                if (cur.length === 0) return { status: 404, body: { success: false, message: 'ไม่พบรายการที่ต้องการแก้ไข (อาจถูกลบไปแล้ว)' } };
                const guard = amendGuard(cur[0] as Row, actor, reason);
                if (guard) return { status: 423, body: guard };
                await saveRevision(sql, 'nursing_assessments', cur[0] as Row, 'update', reason, actor);
                const saved = await sql`
                    UPDATE nursing_assessments SET ${sql({
                        ...v, items: sql.json(v.items as never), details: sql.json(v.details as never),
                        nurse_name: actor.fullname.slice(0, 200),
                        ...signValues(actor, assessmentContent(an, TYPE, v)),
                        version: Number(cur[0].version ?? 1) + 1,
                        updated_at: new Date(), updated_by: actor.username,
                    })}
                    WHERE id = ${id}
                    RETURNING ${SELECT_COLS}`;
                return { status: 200, body: { success: true, message: 'แก้ไขและลงนามใหม่เรียบร้อยแล้ว', data: toRecord(cfg, saved[0] as Row, actor.username) } };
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
        const actor = await actorOr403(user, set);
        if (!isActor(actor)) return actor;
        const reason = reasonOf({ amend_reason: (body as Row | undefined)?.amend_reason ?? (query as Row | undefined)?.amend_reason });
        try {
            const result = await nurse.begin(async sql => {
                const cur = await sql`
                    SELECT * FROM nursing_assessments
                    WHERE id = ${id} AND assessment_type = ${TYPE} AND is_deleted IS NOT TRUE
                    FOR UPDATE`;
                if (cur.length === 0) return { status: 404, body: { success: false, message: 'ไม่พบรายการที่ต้องการลบ' } };
                const guard = amendGuard(cur[0] as Row, actor, reason);
                if (guard) return { status: 423, body: guard };
                await saveRevision(sql, 'nursing_assessments', cur[0] as Row, 'delete', reason, actor);
                await sql`
                    UPDATE nursing_assessments SET is_deleted = TRUE, updated_at = ${new Date()}, updated_by = ${actor.username}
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
