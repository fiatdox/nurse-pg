import type { Context } from 'elysia';
import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { toLocalDate } from '../utils/nursingRecord';
import { fmtLocal, integrityMeta, LATE_ENTRY_HOURS } from '../utils/recordIntegrity';
import { assessmentContent } from './scoredAssessmentController';
import { formContent } from './recordFormsController';

/**
 * เวชระเบียนทางการพยาบาลทั้งชุดของหนึ่ง AN — สำหรับพิมพ์/บันทึกเป็น PDF (ส่งต่อ เบิกจ่าย เก็บถาวร)
 *
 * อ่านทุกตารางบันทึกที่มีคอลัมน์ an แบบทั่วไป (ดูคอลัมน์จาก information_schema)
 * ตารางที่เพิ่มคอลัมน์ภายหลังก็ติดมาในใบพิมพ์เอง ไม่ต้องแก้ที่นี่
 * ทุกครั้งที่เรียกถูกบันทึกใน audit log เป็น export (ดู auditFromContext)
 */

type Row = Record<string, unknown>;

interface Source {
    key: string;
    title: string;
    table: string;
    /** เงื่อนไขเพิ่มเติม (เช่นชนิดของแบบประเมินในตารางรวม) */
    filter?: { column: string; value: string };
}

const SOURCES: Source[] = [
    { key: 'admit', title: 'บันทึกการรับผู้ป่วย', table: 'nursing_admit_records' },
    { key: 'vital', title: 'สัญญาณชีพ', table: 'nursing_vital_records' },
    { key: 'graphic_shift', title: 'ฟอร์มปรอท — รายเวร (I/O)', table: 'nursing_graphic_shift' },
    { key: 'graphic_daily', title: 'ฟอร์มปรอท — รายวัน', table: 'nursing_graphic_daily' },
    { key: 'pain', title: 'การประเมินความปวด', table: 'nursing_pain_records' },
    { key: 'fall_risk', title: 'ความเสี่ยงพลัดตกหกล้ม (Morse)', table: 'nursing_assessments', filter: { column: 'assessment_type', value: 'fall_risk' } },
    { key: 'braden', title: 'แผลกดทับ (Braden Scale)', table: 'nursing_assessments', filter: { column: 'assessment_type', value: 'braden' } },
    { key: 'gcs', title: 'ระดับความรู้สึกตัว (GCS)', table: 'nursing_assessments', filter: { column: 'assessment_type', value: 'gcs' } },
    { key: 'mental_health', title: 'สุขภาพจิต', table: 'nursing_assessments', filter: { column: 'assessment_type', value: 'mental_health' } },
    { key: 'focus', title: 'Focus list', table: 'nursing_focus_records' },
    { key: 'progress', title: 'บันทึกทางการพยาบาล (Progress notes)', table: 'nursing_progress_notes' },
    { key: 'careplan', title: 'แผนการพยาบาล', table: 'nursing_care_plans' },
    { key: 'mar_orders', title: 'คำสั่งยา (MAR)', table: 'nursing_medication_orders' },
    { key: 'mar_admins', title: 'การให้ยา (MAR)', table: 'nursing_medication_admins' },
    { key: 'rrt', title: 'การตาม RRT', table: 'nursing_rrt_calls' },
    { key: 'special_care', title: 'การดูแลพิเศษ', table: 'nursing_record_forms', filter: { column: 'form_type', value: 'special_care' } },
    { key: 'wound_care', title: 'การทำแผล', table: 'nursing_record_forms', filter: { column: 'form_type', value: 'wound_care' } },
    { key: 'restraint', title: 'การผูกยึด', table: 'nursing_record_forms', filter: { column: 'form_type', value: 'restraint' } },
    { key: 'education', title: 'การให้ความรู้', table: 'nursing_record_forms', filter: { column: 'form_type', value: 'education' } },
    { key: 'handover', title: 'การส่งเวร (SBAR)', table: 'nursing_record_forms', filter: { column: 'form_type', value: 'handover' } },
    { key: 'discharge', title: 'การจำหน่าย', table: 'nursing_record_forms', filter: { column: 'form_type', value: 'discharge' } },
];

/** คอลัมน์เวลาเหตุการณ์ที่ใช้เรียง (ตัวแรกที่ตารางมี) */
const TIME_COLS = ['record_datetime', 'admin_datetime', 'administered_at', 'call_datetime', 'start_datetime', 'record_date', 'shift_date', 'created_at'];
/** ไม่ใส่ในใบพิมพ์: สถานะภายใน ชื่อบัญชีผู้ใช้ และค่าที่ใช้ตรวจสอบ */
const HIDDEN = new Set([
    'is_deleted', 'deleted_at', 'deleted_by', 'created_by', 'updated_by', 'signed_by', 'content_hash',
    'staff_id', 'admission_list_id', 'ward_name', 'assessment_type', 'form_type',
]);

let columnCache: { at: number; map: Map<string, Set<string>> } | null = null;

const columnsOf = async () => {
    if (columnCache && Date.now() - columnCache.at < 10 * 60_000) return columnCache.map;
    const tables = [...new Set([...SOURCES.map(s => s.table), 'nursing_record_revisions'])];
    const rows = await nurse`
        SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name IN ${nurse(tables)}`;
    const map = new Map<string, Set<string>>();
    for (const r of rows) {
        const t = String(r.table_name);
        if (!map.has(t)) map.set(t, new Set());
        map.get(t)!.add(String(r.column_name));
    }
    columnCache = { at: Date.now(), map };
    return map;
};

const clean = (v: unknown): unknown => {
    if (v instanceof Date) return fmtLocal(v);
    if (typeof v === 'string') return sanitizeHTML(v);
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Row).map(([k, x]) => [k, clean(x)]));
    return v;
};

const signatureOf = (src: Source, row: Row, timeCol: string) => {
    if (src.table === 'nursing_assessments') return integrityMeta(row, assessmentContent(row.an, row.assessment_type, row), '');
    if (src.table === 'nursing_record_forms') return integrityMeta(row, formContent(row.an, row.form_type, row), '');
    const at = toLocalDate(row[timeCol]);
    const created = toLocalDate(row.created_at);
    return {
        late_entry: !!(at && created && timeCol !== 'created_at' && created.getTime() - at.getTime() > LATE_ENTRY_HOURS * 3600_000),
    };
};

export const getChartByAN = async ({ params, set }: Context) => {
    const an = String((params as { an: string }).an ?? '').trim();
    if (!an || an.length > 20) { set.status = 400; return { success: false, message: 'กรุณาระบุ an' }; }
    try {
        const cols = await columnsOf();
        const sections = [];
        for (const src of SOURCES) {
            const c = cols.get(src.table);
            if (!c || !c.has('an')) continue;
            if (src.filter && !c.has(src.filter.column)) continue;
            const timeCol = TIME_COLS.find(x => c.has(x)) ?? 'id';
            const rows = await nurse`
                SELECT * FROM ${nurse(src.table)}
                WHERE an = ${an}
                  ${src.filter ? nurse`AND ${nurse(src.filter.column)} = ${src.filter.value}` : nurse``}
                  ${c.has('is_deleted') ? nurse`AND is_deleted IS NOT TRUE` : nurse``}
                  ${c.has('deleted_at') ? nurse`AND deleted_at IS NULL` : nurse``}
                ORDER BY ${nurse(timeCol)} ASC, id ASC
                LIMIT 2000`;
            if (rows.length === 0) continue;
            sections.push({
                key: src.key, title: src.title, time_column: timeCol,
                rows: rows.map(r => {
                    const row = r as Row;
                    const sig = signatureOf(src, row, timeCol);
                    const out: Row = {};
                    for (const [k, v] of Object.entries(row)) if (!HIDDEN.has(k)) out[k] = clean(v);
                    return { ...out, _signature: sig };
                }),
            });
        }

        let revisions: Row[] = [];
        if (cols.has('nursing_record_revisions')) {
            revisions = (await nurse`
                SELECT source_table, record_id, version, action, reason, changed_name,
                       TO_CHAR(changed_at, 'YYYY-MM-DD HH24:MI:SS') AS changed_at
                FROM nursing_record_revisions WHERE an = ${an}
                ORDER BY changed_at ASC, id ASC LIMIT 2000`) as Row[];
        }
        return {
            success: true,
            data: { an, generated_at: fmtLocal(new Date()), sections, revisions: revisions.map(r => clean(r)) },
        };
    } catch (error) {
        console.error('Get chart error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

const REVISION_TABLES: Record<string, string> = { assessments: 'nursing_assessments', forms: 'nursing_record_forms' };

/** ประวัติการแก้ไขของแถวหนึ่ง (ฉบับก่อนแก้/ก่อนลบทุกฉบับ) */
export const getRevisions = async ({ params, set }: Context) => {
    const { table, id } = params as { table: string; id: string };
    const source = REVISION_TABLES[table];
    const recordId = Number(id);
    if (!source || !Number.isInteger(recordId) || recordId <= 0) { set.status = 400; return { success: false, message: 'พารามิเตอร์ไม่ถูกต้อง' }; }
    try {
        const rows = await nurse`
            SELECT version, action, reason, changed_name, TO_CHAR(changed_at, 'YYYY-MM-DD HH24:MI:SS') AS changed_at, snapshot
            FROM nursing_record_revisions
            WHERE source_table = ${source} AND record_id = ${recordId}
            ORDER BY version ASC, id ASC`;
        return {
            success: true,
            data: rows.map(r => {
                const snap = (r.snapshot ?? {}) as Row;
                const content: Row = {};
                for (const [k, v] of Object.entries(snap)) if (!HIDDEN.has(k) && k !== 'id' && k !== 'version') content[k] = clean(v);
                return {
                    version: r.version, action: r.action, reason: clean(r.reason),
                    changed_name: clean(r.changed_name), changed_at: r.changed_at, content,
                };
            }),
        };
    } catch (error) {
        if ((error as { code?: string })?.code === '42P01') return { success: true, data: [] };
        console.error('Get revisions error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
