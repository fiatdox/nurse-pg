import { Elysia, t } from 'elysia';
import { authMiddleware } from '../middlewares/authMiddleware';
import { getRecordsAnalytics } from '../controllers/recordsAnalyticsController';
import { getQualityDashboard } from '../controllers/qualityDashboardController';
import { getPressureInjuryDashboard } from '../controllers/pressureInjuryController';
import { getGraphicSheet, saveGraphicShift, saveGraphicDaily, saveGraphicFte } from '../controllers/graphicSheetController';
import { getMonitorVitals } from '../controllers/monitorVitalController';
import {
    getAdmitRecordByAN,
    saveAdmitRecord,
} from '../controllers/nursingRecordsController';
import {
    getPainRecordsByAN,
    savePainRecord,
    deletePainRecord,
    updatePainRecord,
} from '../controllers/painController';
import {
    getFallRiskByAN,
    saveFallRisk,
    updateFallRisk,
    deleteFallRisk,
} from '../controllers/fallRiskController';
import { getRrtByAN, saveRrt, updateRrt, deleteRrt } from '../controllers/rrtController';
import { makeScoredHandlers } from '../controllers/scoredAssessmentController';
import { makeFormHandlers, FORM_ROUTES } from '../controllers/recordFormsController';
import { getChartByAN, getRevisions } from '../controllers/chartController';
import { auditFromContext } from '../utils/auditLog';
import {
    getVitalRecordsByAN,
    saveVitalRecord,
    deleteVitalRecord,
    updateVitalRecord,
} from '../controllers/vitalSignsController';
import {
    getProgressNotesByAN,
    saveProgressNote,
    updateProgressNote,
    deleteProgressNote,
    getProgressNoteRevisions,
    approveProgressNote,
    getPendingApprovals,
    getNursingTerminology,
} from '../controllers/progressNoteController';
import {
    getCarePlansByAN,
    getCarePlansByWard,
    saveCarePlan,
    updateCarePlan,
    deleteCarePlan,
} from '../controllers/carePlanController';
import { suggestCarePlan, getSuggestionStatus } from '../controllers/carePlanAssistController';
import {
    getFocusRecordsByAN,
    getFocusRecordsByWard,
    saveFocusRecord,
    updateFocusRecord,
    completeFocusRecord,
    deleteFocusRecord,
    getFocusRecordRevisions,
    getFocusIndicators,
} from '../controllers/focusRecordController';

import {
    getMarCodes, getMarOrders, createMarOrder, updateMarOrder, verifyMarOrder, discontinueMarOrder, deleteMarOrder,
    getMarAdmins, getMarSchedule, saveMarAdmin, reassessMarAdmin, deleteMarAdmin, getMarAnalytics,
} from '../controllers/marController';

/**
 * route มาตรฐานของแบบบันทึก: GET /:an · POST / · PUT /:id · DELETE /:id
 * แก้/ลบหลังล็อกต้องส่ง amend_reason (PUT ใน body, DELETE ใน query) — ไม่ส่งจะได้ 423 code AMEND_REASON_REQUIRED
 */
type RecordHandlers = Record<"getByAN" | "save" | "update" | "remove", unknown>;
const recordRoutes = (path: string, h: RecordHandlers, title: string) => (app: Elysia) => app
    .get(`/${path}/:an`, h.getByAN as never, {
        params: t.Object({ an: t.String() }),
        detail: { summary: `${title}: ดึงตาม AN (ใหม่สุดก่อน) พร้อมข้อมูลการลงนาม` },
    })
    .post(`/${path}`, h.save as never, {
        body: t.Object({ an: t.String(), ward_code: t.String() }, { additionalProperties: true }),
        detail: { summary: `${title}: บันทึกและลงนาม (ผู้ลงนามจาก token)` },
    })
    .put(`/${path}/:id`, h.update as never, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ an: t.String(), ward_code: t.String() }, { additionalProperties: true }),
        detail: { summary: `${title}: แก้ไข (เก็บฉบับเดิม · หลังล็อกต้องมี amend_reason)` },
    })
    .delete(`/${path}/:id`, h.remove as never, {
        params: t.Object({ id: t.String() }),
        query: t.Object({ amend_reason: t.Optional(t.String()) }),
        detail: { summary: `${title}: ลบ (soft delete · เก็บฉบับเดิม · หลังล็อกต้องมี amend_reason)` },
    });

const MAR_ORDER_BODY = t.Object({
    an: t.String(), hn: t.Optional(t.String()), ward_code: t.String(), ward_name: t.Optional(t.String()),
    medication_name: t.String({ maxLength: 200 }), generic_name: t.Optional(t.String({ maxLength: 200 })),
    dose_value: t.Number(), dose_unit: t.String({ maxLength: 20 }), route: t.String(),
    frequency_code: t.String(), schedule_times: t.Optional(t.Union([t.Array(t.String(), { maxItems: 12 }), t.Null()])),
    start_datetime: t.String(), end_date: t.Optional(t.Union([t.String(), t.Null()])),
    prn_reason: t.Optional(t.String({ maxLength: 200 })),
    prn_min_interval_hours: t.Optional(t.Union([t.Number(), t.Null()])),
    prn_max_per_day: t.Optional(t.Union([t.Number(), t.Null()])),
    time_critical: t.Optional(t.Boolean()), high_alert: t.Optional(t.Boolean()),
    drug_class: t.Optional(t.String()), doctor_name: t.Optional(t.String({ maxLength: 100 })),
    note: t.Optional(t.String({ maxLength: 500 })),
});

export const nursingRecordsRoutes = new Elysia({ prefix: '/api/v1/nursing-records' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['Nursing Records'] } })
    // audit log: ใครเปิดดู/บันทึก/แก้/ลบ/พิมพ์ เวชระเบียนของ AN ไหน (เฉพาะคำขอที่มี AN หรือ id)
    .onAfterResponse(ctx => auditFromContext(ctx as never))

    .get('/admit/:an', getAdmitRecordByAN, {
        params: t.Object({ an: t.String() }),
        detail: { summary: 'ดึงบันทึกแรกรับผู้ป่วย (admit record) ตาม AN' },
    })
    // รับฟิลด์เพิ่มได้ตามฟอร์ม แต่ controller จะคัดเฉพาะคอลัมน์ที่มีจริงในตาราง
    .post('/admit', saveAdmitRecord, {
        body: t.Object(
            {
                an: t.String(),
                ward_code: t.String(),
            },
            { additionalProperties: true }
        ),
        detail: { summary: 'บันทึก/แก้ไขบันทึกแรกรับผู้ป่วย (หนึ่ง AN ต่อหนึ่งใบ)' },
    })

    // ---------- สัญญาณชีพ (Vital Signs) ----------
    .get('/vital/:an', getVitalRecordsByAN, {
        params: t.Object({ an: t.String() }),
        query: t.Object({ limit: t.Optional(t.String()) }),
        detail: { summary: 'ดึงสัญญาณชีพตาม AN พร้อมกลุ่มอายุสำหรับช่วงค่าปกติ (ใหม่สุดก่อน)' },
    })
    // หนึ่ง AN มีได้หลายครั้ง ทุกครั้งที่วัดคือแถวใหม่เพื่อให้เห็นแนวโน้ม
    // ไม่รับ nurse_name จาก client — ผู้บันทึกมาจากบัญชีที่เข้าสู่ระบบเท่านั้น
    .post('/vital', saveVitalRecord, {
        body: t.Object(
            {
                an: t.String(),
                ward_code: t.String(),
            },
            { additionalProperties: true }
        ),
        detail: { summary: 'บันทึกสัญญาณชีพ (ผู้บันทึกจาก token, คำนวณ MAP / PP / NEWS2 อัตโนมัติ)' },
    })
    // แก้แถวเดิม: ผู้วัดคงเดิม ผู้แก้มาจาก token · คำนวณ NEWS2 ใหม่
    .put('/vital/:id', updateVitalRecord, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ an: t.String() }, { additionalProperties: true }),
        detail: { summary: 'แก้ไขสัญญาณชีพ (แถวเดิม ต้องตรง an, คำนวณ NEWS2 ใหม่)' },
    })
    .delete('/vital/:id', deleteVitalRecord, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ลบสัญญาณชีพ (soft delete)' },
    })

    // ---------- บันทึกการให้ยา (MAR) ----------
    // ผู้บันทึก ผู้ตรวจทาน ผู้ตรวจซ้ำ มาจากบัญชีที่เข้าสู่ระบบ ไม่รับชื่อจาก client
    .get('/mar/codes', getMarCodes, {
        detail: { summary: 'รหัสทางให้ยา ความถี่ กลุ่มยา เหตุผลงดยา ที่ server ใช้ตรวจ' },
    })
    .get('/mar/orders/:an', getMarOrders, {
        params: t.Object({ an: t.String() }),
        detail: { summary: 'คำสั่งยาของผู้ป่วย (คำสั่งที่ยังใช้อยู่ก่อน)' },
    })
    .post('/mar/orders', createMarOrder, {
        body: MAR_ORDER_BODY,
        detail: { summary: 'บันทึกคำสั่งยาที่คัดลอกจากคำสั่งแพทย์ (รอพยาบาลอีกคนตรวจทาน)' },
    })
    .put('/mar/orders/:id', updateMarOrder, {
        params: t.Object({ id: t.String() }),
        body: MAR_ORDER_BODY,
        detail: { summary: 'แก้คำสั่งยา — เฉพาะที่ยังไม่ตรวจทานและยังไม่หยุดยา' },
    })
    .post('/mar/orders/:id/verify', verifyMarOrder, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ตรวจทานคำสั่งยา (พยาบาลวิชาชีพ คนละคนกับผู้คัดลอก)' },
    })
    .post('/mar/orders/:id/discontinue', discontinueMarOrder, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ reason: t.String({ maxLength: 300 }), at: t.Optional(t.String()) }),
        detail: { summary: 'หยุดยา — มื้อหลังเวลาหยุดไม่นับว่าควรให้' },
    })
    .delete('/mar/orders/:id', deleteMarOrder, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ reason: t.String({ maxLength: 300 }) }),
        detail: { summary: 'ลบคำสั่งที่บันทึกผิด (เฉพาะที่ยังไม่มีการให้ยา)' },
    })
    .get('/mar/admins/:an', getMarAdmins, {
        params: t.Object({ an: t.String() }),
        query: t.Object({ limit: t.Optional(t.String()) }),
        detail: { summary: 'ประวัติการให้ยาของผู้ป่วย (ใหม่สุดก่อน)' },
    })
    .get('/mar/schedule/:an', getMarSchedule, {
        params: t.Object({ an: t.String() }),
        query: t.Object({ date: t.Optional(t.String()) }),
        detail: { summary: 'มื้อยาของผู้ป่วยหนึ่งวันพร้อมสถานะ (ตรงเวลา / ช้า / ขาด / ถึงเวลา)' },
    })
    .post('/mar/admin', saveMarAdmin, {
        body: t.Object({
            order_id: t.Number(), an: t.String(), ward_code: t.String(), ward_name: t.Optional(t.String()),
            scheduled_at: t.Optional(t.Union([t.String(), t.Null()])), admin_datetime: t.Optional(t.String()),
            dose_value: t.Optional(t.Union([t.Number(), t.Null()])), route: t.Optional(t.String()),
            site: t.Optional(t.String({ maxLength: 50 })), status: t.String(),
            reason_code: t.Optional(t.Union([t.String(), t.Null()])), held_reason: t.Optional(t.String({ maxLength: 500 })),
            double_checked_by: t.Optional(t.Union([t.String({ maxLength: 20 }), t.Null()])),
            prn_indication: t.Optional(t.String({ maxLength: 200 })),
            pre_score: t.Optional(t.Union([t.Number(), t.Null()])), post_score: t.Optional(t.Union([t.Number(), t.Null()])),
            reassessed_at: t.Optional(t.Union([t.String(), t.Null()])),
            adverse_reaction: t.Optional(t.Boolean()), adverse_note: t.Optional(t.String({ maxLength: 500 })),
            note: t.Optional(t.String({ maxLength: 500 })),
        }),
        detail: { summary: 'บันทึกการให้ยา / ไม่ได้ให้ยา หนึ่งมื้อ (ยาความเสี่ยงสูงต้องมีผู้ตรวจซ้ำ)' },
    })
    .post('/mar/admin/:id/reassess', reassessMarAdmin, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ post_score: t.Number(), reassessed_at: t.Optional(t.String()) }),
        detail: { summary: 'ประเมินผลหลังให้ยา PRN' },
    })
    .delete('/mar/admin/:id', deleteMarAdmin, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ reason: t.String({ maxLength: 300 }) }),
        detail: { summary: 'ลบบันทึกการให้ยาที่ผิด (soft delete พร้อมเหตุผล)' },
    })
    .post('/mar/analytics', getMarAnalytics, {
        body: t.Object({
            date_from: t.String(), date_to: t.String(),
            wards: t.Optional(t.Array(t.String(), { maxItems: 100 })),
        }),
        detail: { summary: 'ตัวชี้วัดการบริหารยา: ตรงเวลา ขาดมื้อ เหตุผลงดยา ยาความเสี่ยงสูง PRN การตรวจทานคำสั่ง' },
    })

    // ---------- ค่าจาก central monitor (ตัวช่วยกรอกสัญญาณชีพ ไม่บันทึกเอง) ----------
    .get('/monitor/:an', getMonitorVitals, {
        params: t.Object({ an: t.String({ maxLength: 20 }) }),
        query: t.Object({ from: t.String({ maxLength: 19 }), to: t.String({ maxLength: 19 }) }),
        detail: { summary: 'ค่ารายนาทีจาก central monitor ของ AN ในช่วงเวลา (ไม่เกิน 24 ชม.) — ใช้เติมฟอร์มสัญญาณชีพ' },
    })

    // ---------- ฟอร์มปรอท (graphic sheet) ----------
    .get('/graphic/:an', getGraphicSheet, {
        params: t.Object({ an: t.String() }),
        query: t.Object({ from: t.String() }),
        detail: { summary: 'ฟอร์มปรอท 7 วัน: สัญญาณชีพ ความปวด ยาที่ให้ (จาก MAR) I/O รายเวร และข้อมูลรายวัน' },
    })
    .put('/graphic/shift', saveGraphicShift, {
        body: t.Object({
            an: t.String({ maxLength: 20 }), record_date: t.String(), shift: t.String(),
            ward_code: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])), ward_name: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])),
            oral_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), parenteral_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), intake_other1_label: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])), intake_other1_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
            intake_other2_label: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])), intake_other2_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
            urine_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), drainage_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), output_other1_label: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])), output_other1_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
            output_other2_label: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])), output_other2_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
            blood_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), blood_loss_ml: t.Optional(t.Union([t.Number(), t.String(), t.Null()])),
            blood_items: t.Optional(t.Union([t.Array(t.Object({
                product: t.String({ maxLength: 20 }),
                units: t.Union([t.Number(), t.String(), t.Null()]),
                ml: t.Union([t.Number(), t.String(), t.Null()]),
            }), { maxItems: 20 }), t.Null()])),
        }),
        detail: { summary: 'ฟอร์มปรอท: บันทึก/แก้สารน้ำเข้า-ออกของหนึ่งเวร (รวมเลือดและส่วนประกอบของเลือด / เสียเลือด)' },
    })
    .put('/graphic/fte', saveGraphicFte, {
        body: t.Object({
            an: t.String({ maxLength: 20 }), record_date: t.String({ maxLength: 10 }), shift: t.String({ maxLength: 10 }),
            severity_level_id: t.Union([t.Number(), t.Null()]),
            care_level_id: t.Union([t.Number(), t.Null()]),
        }),
        detail: { summary: 'ฟอร์มปรอท: ระดับผู้ป่วย (Level 1–5) และการดูแล (ปกติ/O2/HFNC/Vent) ของหนึ่งเวร — ลงตารางเดียวกับหน้าบันทึกประจำวัน ใช้คิด FTE · ว่างทั้งคู่ = ยกเลิกรายการของเวรนั้น' },
    })
    .put('/graphic/daily', saveGraphicDaily, {
        body: t.Object({
            an: t.String({ maxLength: 20 }), record_date: t.String(),
            ward_code: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])), ward_name: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])),
            stool_count: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), urine_count: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), patient_type: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])),
            weight_kg: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), height_cm: t.Optional(t.Union([t.Number(), t.String(), t.Null()])), diet: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])),
            is_operation_day: t.Optional(t.Boolean()), note: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])),
        }),
        detail: { summary: 'ฟอร์มปรอท: บันทึก/แก้ข้อมูลรายวัน (stool, ปัสสาวะ, ประเภทผู้ป่วย, Wt/Ht/Diet, วันผ่าตัด)' },
    })

    .post('/analytics', getRecordsAnalytics, {
        body: t.Object({
            date_from: t.String(), date_to: t.String(),
            wards: t.Optional(t.Array(t.String(), { maxItems: 100 })),
        }),
        detail: { summary: 'วิเคราะห์บันทึกทางการพยาบาล: NEWS2 การตอบสนอง ช่องว่างการวัด รหัส NANDA/NIC/NOC Focus list คัดกรองแรกรับ ความปวด' },
    })
    .post('/quality', getQualityDashboard, {
        body: t.Object({
            date_from: t.String(), date_to: t.String(),
            wards: t.Optional(t.Array(t.String(), { maxItems: 100 })),
        }),
        detail: { summary: 'ตัวชี้วัดคุณภาพ (HA) และความครบถ้วนของการบันทึก ตามรอบที่ควรประเมิน รายหอ และรายผู้ป่วยที่ยังขาด' },
    })
    .post('/pressure-injury', getPressureInjuryDashboard, {
        body: t.Object({
            date_from: t.String(), date_to: t.String(),
            wards: t.Optional(t.Array(t.String(), { maxItems: 100 })),
        }),
        detail: { summary: 'Dashboard แผลกดทับ (Braden): ระดับความเสี่ยง แนวโน้ม คะแนนรายด้าน แผลเกิดในโรงพยาบาล/มีมาก่อนรับ Stage ตำแหน่ง รายหอ รายประเภทผู้ป่วย และรายชื่อที่ต้องเฝ้าระวัง' },
    })

    // ---------- แบบประเมินความปวด ----------
    .get('/pain/:an', getPainRecordsByAN, {
        params: t.Object({ an: t.String() }),
        query: t.Object({ limit: t.Optional(t.String()) }),
        detail: { summary: 'ดึงประวัติการประเมินความปวดตาม AN (ใหม่สุดก่อน)' },
    })
    // หนึ่ง AN มีได้หลายครั้ง ทุกครั้งที่บันทึกคือแถวใหม่เพื่อให้เห็นแนวโน้ม
    .post('/pain', savePainRecord, {
        body: t.Object(
            {
                an: t.String(),
                ward_code: t.String(),
                nurse_name: t.String(),
                pain_score: t.Number(),
            },
            { additionalProperties: true }
        ),
        detail: { summary: 'บันทึกการประเมินความปวด' },
    })
    .put('/pain/:id', updatePainRecord, {
        params: t.Object({ id: t.String() }),
        body: t.Object(
            {
                an: t.String(),
                ward_code: t.String(),
                nurse_name: t.String(),
                pain_score: t.Number(),
            },
            { additionalProperties: true }
        ),
        detail: { summary: 'แก้ไขการประเมินความปวด (แถวเดิม ต้องตรง an)' },
    })
    .delete('/pain/:id', deletePainRecord, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ลบการประเมินความปวด (soft delete)' },
    })

    // ---------- แบบประเมินความเสี่ยงพลัดตกหกล้ม (Morse Fall Scale) ----------
    // เก็บใน nursing_assessments · วันละ 1 ครั้งต่อ AN (วันเดิมให้แก้รายการเดิม) · คะแนนคำนวณที่ server
    .get('/fall-risk/:an', getFallRiskByAN, {
        params: t.Object({ an: t.String() }),
        detail: { summary: 'ดึงการประเมิน Morse Fall Scale ตาม AN (ใหม่สุดก่อน)' },
    })
    .post('/fall-risk', saveFallRisk, {
        body: t.Object({ an: t.String(), ward_code: t.String() }, { additionalProperties: true }),
        detail: { summary: 'บันทึกการประเมิน Morse Fall Scale (วันละ 1 ครั้ง)' },
    })
    .put('/fall-risk/:id', updateFallRisk, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ an: t.String(), ward_code: t.String() }, { additionalProperties: true }),
        detail: { summary: 'แก้ไขการประเมิน Morse Fall Scale (แถวเดิม ต้องตรง an)' },
    })
    .delete('/fall-risk/:id', deleteFallRisk, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ลบการประเมิน Morse Fall Scale (soft delete)' },
    })

    // ---------- การตามทีม RRT (NEWS2 ≥ 5) และคัดกรอง sepsis (qSOFA) ----------
    // ผู้บันทึกมาจาก token · NEWS2/qSOFA เอาจากสัญญาณชีพที่อ้างถึง ไม่รับจาก client
    .get('/rrt/:an', getRrtByAN, {
        params: t.Object({ an: t.String() }),
        detail: { summary: 'บันทึกการตาม RRT + สัญญาณชีพที่ถึงเกณฑ์ (NEWS2 ≥ 5) และรายการที่ยังไม่มีบันทึก' },
    })
    .post('/rrt', saveRrt, {
        body: t.Object({ an: t.String() }, { additionalProperties: true }),
        detail: { summary: 'บันทึกการตาม RRT (ตาม/ไม่ได้ตามพร้อมเหตุผล, เวลาทีมมาถึง, ผลลัพธ์, คัดกรอง sepsis)' },
    })
    .put('/rrt/:id', updateRrt, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ an: t.String() }, { additionalProperties: true }),
        detail: { summary: 'แก้ไขบันทึกการตาม RRT (แถวเดิม ต้องตรง an)' },
    })
    .delete('/rrt/:id', deleteRrt, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ลบบันทึกการตาม RRT (soft delete)' },
    })

    // ---------- บันทึกทางการพยาบาล (Progress Notes) ----------
    .get('/nursing/:an', getProgressNotesByAN, {
        params: t.Object({ an: t.String() }),
        query: t.Object({
            limit: t.Optional(t.String()),
            // status=approved สำหรับออกเวชระเบียน ร่างจะไม่ติดไปด้วย
            status: t.Optional(t.String()),
        }),
        detail: { summary: 'ดึงบันทึกทางการพยาบาลตาม AN (ใหม่สุดก่อน · status=approved เพื่อตัดร่างออก)' },
    })
    // ไม่รับ nurse_name จาก client — ผู้บันทึกมาจากบัญชีที่เข้าสู่ระบบเท่านั้น
    .post('/nursing', saveProgressNote, {
        body: t.Object(
            {
                an: t.String(),
                ward_code: t.String(),
            },
            { additionalProperties: true }
        ),
        detail: { summary: 'บันทึกทางการพยาบาล (DAR / FOCUS / SOAP / SOAPIE / PIE)' },
    })
    // แก้ร่างไม่ต้องมีเหตุผล แต่แก้บันทึกที่อนุมัติแล้วต้องมีเสมอ — controller เป็นคนตัดสิน
    // จึงประกาศเป็น optional ตรงนี้ ไม่งั้นจะถูกปฏิเสธเป็น 422 ก่อนถึง controller
    .put('/nursing/:id', updateProgressNote, {
        params: t.Object({ id: t.String() }),
        body: t.Object(
            { amend_reason: t.Optional(t.String()) },
            { additionalProperties: true }
        ),
        detail: { summary: 'แก้ไขบันทึก (ร่างแก้ได้เลย · ที่อนุมัติแล้วต้องระบุเหตุผลและเก็บฉบับเดิม)' },
    })
    .delete('/nursing/:id', deleteProgressNote, {
        params: t.Object({ id: t.String() }),
        query: t.Object({ reason: t.Optional(t.String()) }),
        detail: { summary: 'ยกเลิกบันทึกทางการพยาบาล (ต้องระบุเหตุผล เก็บแถวไว้เสมอ)' },
    })
    // ใช้ path ขึ้นต้นด้วยคำคงที่ ไม่ใช่ /nursing/:id/... เพราะ router ของ Elysia
    // ไม่ยอมให้ตำแหน่งเดียวกันมีชื่อพารามิเตอร์ต่างกัน (ชนกับ GET /nursing/:an)
    .get('/nursing-revisions/:id', getProgressNoteRevisions, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ประวัติการแก้ไขของบันทึกหนึ่งฉบับ' },
    })
    // ผู้อนุมัติมาจาก token ไม่รับจาก body — ลายเซ็นต้องเป็นของคนที่เซ็นจริง
    .post('/nursing-approve/:id', approveProgressNote, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'พยาบาลวิชาชีพอนุมัติร่าง ให้บันทึกเข้าเวชระเบียน (ใช้ชื่อจากบัญชีที่ล็อกอิน)' },
    })
    .get('/nursing-pending', getPendingApprovals, {
        query: t.Object({ ward_code: t.String() }),
        detail: { summary: 'ร่างที่รออนุมัติของหอผู้ป่วย (คิวงานของพยาบาลผู้ตรวจสอบ)' },
    })

    // ---------- ข้อมูลอ้างอิงสำหรับฟอร์ม ----------
    .get('/terminology', getNursingTerminology, {
        detail: { summary: 'ชุดคำมาตรฐาน NANDA-I / NIC / NOC สำหรับ dropdown' },
    })
    // ---------- แผนการพยาบาล (Nursing Care Plan) ----------
    // ใช้ path ขึ้นต้นด้วยคำคงที่ ไม่ใช่ /careplan?ward_code= เพื่อให้แยกจาก /careplan/:an ชัดเจน
    .get('/careplan-ward', getCarePlansByWard, {
        query: t.Object({
            ward_code: t.String(),
            status: t.Optional(t.String()),
            limit: t.Optional(t.String()),
        }),
        detail: { summary: 'แผนการพยาบาลทั้งหอผู้ป่วย พร้อมสรุปรายผู้ป่วย (ไม่ระบุ status = เอาเฉพาะที่ดำเนินการอยู่)' },
    })
    .get('/careplan/:an', getCarePlansByAN, {
        params: t.Object({ an: t.String() }),
        query: t.Object({ status: t.Optional(t.String()) }),
        detail: { summary: 'แผนการพยาบาลทั้งหมดของผู้ป่วย (กรองด้วย status ได้)' },
    })
    // ไม่รับ nurse_name จาก client — ผู้วางแผนมาจากบัญชีที่เข้าสู่ระบบเท่านั้น
    .post('/careplan', saveCarePlan, {
        body: t.Object(
            {
                an: t.String(),
                ward_code: t.String(),
            },
            { additionalProperties: true }
        ),
        detail: { summary: 'เพิ่มข้อวินิจฉัยทางการพยาบาล (กันข้อวินิจฉัยเดิมเปิดค้างซ้ำ)' },
    })
    .put('/careplan/:id', updateCarePlan, {
        params: t.Object({ id: t.String() }),
        body: t.Object({}, { additionalProperties: true }),
        detail: { summary: 'แก้ไขแผน / ปิดแผนเป็นบรรลุเป้าหมายหรือปรับแผน (ส่งเฉพาะช่องที่แก้ได้)' },
    })
    // ร่างเท่านั้น ไม่บันทึกอะไร พยาบาลต้องกดบันทึกเองผ่าน POST /careplan
    .post('/careplan-suggest', suggestCarePlan, {
        body: t.Object(
            {
                an: t.String(),
                nursing_diagnosis: t.String(),
                related_to: t.Optional(t.String()),
                goal: t.Optional(t.String()),
            },
            { additionalProperties: true }
        ),
        detail: { summary: 'สั่งให้โมเดลในเครือข่ายโรงพยาบาลร่างกิจกรรมการพยาบาล (ตอบ job_id ทันที ไม่ค้างสาย)' },
    })
    // โมเดลใช้เวลานานกว่าที่ proxy ระหว่างทางยอมให้ค้างสาย จึงต้องถามผลเป็นระยะแทนการรอ
    .get('/careplan-suggest/:jobId', getSuggestionStatus, {
        params: t.Object({ jobId: t.String() }),
        detail: { summary: 'ถามผลของคำขอร่าง (pending / done / error)' },
    })
    .delete('/careplan/:id', deleteCarePlan, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ลบแผนการพยาบาล (soft delete · แผนที่มีบันทึกอ้างถึงแล้วลบไม่ได้)' },
    })
    // ---------- แผนการพยาบาลแบบ Focus list ----------
    // ใช้ path ขึ้นต้นด้วยคำคงที่เหมือนกลุ่มอื่น เพราะ router ของ Elysia
    // ไม่ยอมให้ตำแหน่งเดียวกันมีชื่อพารามิเตอร์ต่างกัน
    .get('/focus-ward', getFocusRecordsByWard, {
        query: t.Object({
            ward_code: t.String(),
            status: t.Optional(t.String()),
            template_code: t.Optional(t.String()),
            from: t.Optional(t.String()),
            to: t.Optional(t.String()),
            limit: t.Optional(t.String()),
        }),
        detail: { summary: 'ใบ Focus ทั้งหอผู้ป่วย (ดูว่าใบไหนยังค้างเป็นร่าง)' },
    })
    // เหตุผลหลักที่ผลประเมินเป็นช่องติ๊ก — สรุปเป็นตัวชี้วัดได้โดยไม่ต้องเปิดอ่านทีละใบ
    .get('/focus-indicators', getFocusIndicators, {
        query: t.Object({
            template_code: t.String(),
            ward_code: t.Optional(t.String()),
            from: t.Optional(t.String()),
            to: t.Optional(t.String()),
        }),
        detail: { summary: 'สรุปผลการประเมินเป็นตัวชี้วัด (นับเฉพาะใบที่ปิดแล้ว)' },
    })
    .get('/focus-revisions/:id', getFocusRecordRevisions, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ประวัติการแก้ไขของใบ Focus หนึ่งใบ' },
    })
    .get('/focus/:an', getFocusRecordsByAN, {
        params: t.Object({ an: t.String() }),
        query: t.Object({ status: t.Optional(t.String()) }),
        detail: { summary: 'ใบ Focus ทั้งหมดของผู้ป่วย (กรองด้วย status ได้)' },
    })
    // ไม่รับ nurse_name จาก client — ผู้บันทึกมาจากบัญชีที่เข้าสู่ระบบเท่านั้น
    .post('/focus', saveFocusRecord, {
        body: t.Object(
            {
                an: t.String(),
                // รับเป็นข้อความได้ด้วย เพราะ id เป็น bigint ซึ่ง postgres.js คืนมาเป็น string
                // หน้าจอที่ส่งค่าที่เพิ่งอ่านมาจาก API กลับมาตรงๆ จึงส่งเป็นข้อความ
                // controller แปลงเป็นตัวเลขและตรวจว่าเป็นจำนวนเต็มบวกอยู่แล้ว
                template_id: t.Union([t.Number(), t.String()]),
            },
            { additionalProperties: true }
        ),
        detail: { summary: 'เปิดใบ Focus จากแม่แบบ (คัดลอกโครงแม่แบบติดไปกับใบ)' },
    })
    // แก้ร่างไม่ต้องมีเหตุผล แต่แก้ใบที่ปิดแล้วต้องมีเสมอ — controller เป็นคนตัดสิน
    .put('/focus/:id', updateFocusRecord, {
        params: t.Object({ id: t.String() }),
        body: t.Object(
            { amend_reason: t.Optional(t.String()) },
            { additionalProperties: true }
        ),
        detail: { summary: 'บันทึกผลการประเมิน (ใบที่ปิดแล้วต้องระบุเหตุผลและเก็บฉบับเดิม)' },
    })
    .post('/focus-complete/:id', completeFocusRecord, {
        params: t.Object({ id: t.String() }),
        detail: { summary: 'ปิดใบให้เข้าเวชระเบียน (ทุกระยะต้องมีผลประเมินอย่างน้อยหนึ่งรายการ)' },
    })
    .delete('/focus/:id', deleteFocusRecord, {
        params: t.Object({ id: t.String() }),
        query: t.Object({ reason: t.Optional(t.String()) }),
        detail: { summary: 'ยกเลิกใบ Focus (ใบที่ปิดแล้วต้องระบุเหตุผล เก็บแถวไว้เสมอ)' },
    })

    // ชื่อเดิมที่หน้าบันทึกทางการพยาบาลใช้ผูก note กลับไปที่ข้อวินิจฉัย
    .get('/care-plans/:an', getCarePlansByAN, {
        params: t.Object({ an: t.String() }),
        query: t.Object({ status: t.Optional(t.String()) }),
        detail: { summary: 'แผนการพยาบาลของผู้ป่วย ใช้ผูกบันทึกกลับไปที่ข้อวินิจฉัย' },
    })

    // ---------- แบบประเมินที่ให้คะแนน (nursing_assessments) ----------
    .use(recordRoutes('braden', makeScoredHandlers('braden'), 'Braden Scale'))
    .use(recordRoutes('gcs', makeScoredHandlers('gcs'), 'GCS'))
    .use(recordRoutes('mental-health', makeScoredHandlers('mental_health'), 'สุขภาพจิต (ST-5/2Q/9Q)'))

    // ---------- แบบบันทึกอื่น (nursing_record_forms) ----------
    .use(recordRoutes('handover', makeFormHandlers(FORM_ROUTES.handover), 'การส่งเวร (SBAR)'))
    .use(recordRoutes('education', makeFormHandlers(FORM_ROUTES.education), 'การให้ความรู้'))
    .use(recordRoutes('restraint', makeFormHandlers(FORM_ROUTES.restraint), 'การผูกยึด'))
    .use(recordRoutes('special', makeFormHandlers(FORM_ROUTES.special), 'การดูแลพิเศษ'))
    .use(recordRoutes('wound-care', makeFormHandlers(FORM_ROUTES['wound-care']), 'การทำแผล'))
    .use(recordRoutes('discharge', makeFormHandlers(FORM_ROUTES.discharge), 'การจำหน่าย (หนึ่ง AN หนึ่งใบ)'))

    // ---------- เวชระเบียนทั้งชุด + ประวัติการแก้ไข ----------
    .get('/chart/:an', getChartByAN, {
        params: t.Object({ an: t.String() }),
        detail: { summary: 'เวชระเบียนทางการพยาบาลทั้งชุดของ AN สำหรับพิมพ์/PDF (บันทึก audit เป็น export)' },
    })
    .get('/revisions/:table/:id', getRevisions, {
        params: t.Object({ table: t.String(), id: t.String() }),
        detail: { summary: 'ประวัติการแก้ไขของแบบบันทึกหนึ่งรายการ (table = assessments | forms)' },
    });
