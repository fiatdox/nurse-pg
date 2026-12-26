import { Elysia, t } from 'elysia';
import { authMiddleware } from '../middlewares/authMiddleware';
import {
    getAiSetting, setAiSetting, getOcrSetting, setOcrSetting, getRxFileViewSetting, setRxFileViewSetting, getRxStampSetting, setRxStampSetting,
} from '../controllers/systemSettingsController';
import { getStaffOtpSetting, setStaffOtpSetting } from '../controllers/staffOtpSettingController';
import { getRxChemoSetting, setRxChemoSetting, listHisDepartments } from '../controllers/rxChemoController';
import { getHnReadStats } from '../controllers/rxHnReadStatsController';
import { getServerMetrics } from '../controllers/serverMetricsController';
import {
    getMyMenuAccess, getMenuMatrix, saveMenuAccess, resetMenuAccess,
} from '../controllers/menuAccessController';
import {
    getWardsV1,
    getWardUnits,
    getSpclty,
    getAdmissionType,
    getAdmissionSeverityLV,
    getAdmissionChangeShiftTypes,
    getAdmissionShiftCareLevels
} from '../controllers/systemController';

export const systemRoutes = new Elysia({ prefix: '/api/v1/system' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['System'] } })
    .get('/wardsV1', getWardsV1)
    .get('/ward-units', getWardUnits)
    .get('/spclty', getSpclty)
    .get('/admission-types', getAdmissionType)
    // เพิ่มเส้นทางสำหรับดึงข้อมูลประเภทเวร
    .get('/admission-change-shift-types', getAdmissionChangeShiftTypes)
    // เพิ่มเส้นทางสำหรับดึงข้อมูลระดับการดูแลผู้ป่วยในเวร
    .get('/admission-shift-care-levels', getAdmissionShiftCareLevels)
    .get('/admission-severity-levels', getAdmissionSeverityLV)

    // ---------- ค่าตั้งผู้ช่วย AI ----------
    // อ่านได้ทุกคน เพราะหน้าจอต้องรู้ว่าจะแสดงปุ่มผู้ช่วยหรือไม่
    .get('/ai-setting', getAiSetting, {
        detail: { summary: 'สถานะผู้ช่วย AI และผู้ใช้คนนี้แก้ได้หรือไม่' },
    })
    // เปลี่ยนได้เฉพาะผู้ดูแลระบบ ตรวจสิทธิ์ที่ controller ไม่ใช่ที่หน้าจอ
    .put('/ai-setting', setAiSetting, {
        body: t.Object({ enabled: t.Boolean() }),
        detail: { summary: 'เปิด/ปิดผู้ช่วย AI ทั้งระบบ (เฉพาะผู้ดูแลระบบ)' },
    })
    .get('/ocr-setting', getOcrSetting, {
        detail: { summary: 'เครื่องมือ OCR ที่ใช้อ่าน HN จากภาพใบสั่งยา และผู้ใช้คนนี้แก้ได้หรือไม่' },
    })
    .put('/ocr-setting', setOcrSetting, {
        body: t.Object({
            engine: t.Union([t.Literal('tesseract'), t.Literal('paddle'), t.Literal('paddle_small'), t.Literal('paddle_medium')]),
        }),
        detail: { summary: 'เลือกเครื่องมือ OCR: tesseract / paddle / paddle_small / paddle_medium (เฉพาะผู้ดูแลระบบ)' },
    })
    // วิธีแสดงไฟล์ใบสั่งยาหลายไฟล์ อ่านได้ทุกคน (ตัวดูไฟล์ต้องรู้) แก้ได้เฉพาะแอดมิน
    .get('/rx-file-view-setting', getRxFileViewSetting, {
        detail: { summary: 'วิธีแสดงไฟล์ใบสั่งยาหลายไฟล์ (tabs / stack) และผู้ใช้คนนี้แก้ได้หรือไม่' },
    })
    .put('/rx-file-view-setting', setRxFileViewSetting, {
        body: t.Object({ mode: t.Union([t.Literal('tabs'), t.Literal('stack')]) }),
        detail: { summary: 'เลือกวิธีแสดงไฟล์ใบสั่งยา: tabs / stack (เฉพาะผู้ดูแลระบบ)' },
    })
    // ตำแหน่งตรา "สแกน" อ่านได้ทุกคน (หน้าส่งใบ/ตัวดูไฟล์ต้องรู้) แก้ได้เฉพาะแอดมิน
    .get('/rx-stamp-setting', getRxStampSetting, {
        detail: { summary: 'ตำแหน่งตรา "สแกน" บนไฟล์ใบสั่งยา (มม. บน A4) และผู้ใช้คนนี้แก้ได้หรือไม่' },
    })
    .put('/rx-stamp-setting', setRxStampSetting, {
        body: t.Object({
            left_mm: t.Number({ minimum: 0, maximum: 180 }),
            top_mm: t.Number({ minimum: 0, maximum: 260 }),
            size_mm: t.Number({ minimum: 4, maximum: 20 }),
        }),
        detail: { summary: 'ตั้งตำแหน่งและขนาดตรา "สแกน" (มม. บน A4 · เฉพาะผู้ดูแลระบบ)' },
    })
    // งานเคมีบำบัดส่งใบสั่งยา อ่านได้ทุกคน (หน้าส่งใบต้องรู้) แก้ได้เฉพาะแอดมิน
    .get('/rx-chemo-setting', getRxChemoSetting, {
        detail: { summary: 'หอที่เป็นงานเคมีบำบัด + แผนก HOSxP ที่ใช้ตรวจผู้ป่วยนอก และผู้ใช้คนนี้แก้ได้หรือไม่' },
    })
    .put('/rx-chemo-setting', setRxChemoSetting, {
        body: t.Object({
            ward: t.Union([t.Integer({ minimum: 1 }), t.Null()]),
            depcodes: t.Array(t.String({ maxLength: 10 }), { maxItems: 20 }),
        }),
        detail: { summary: 'ตั้งหองานเคมีบำบัดและแผนก HOSxP (ward = null ปิดใช้งาน · เฉพาะผู้ดูแลระบบ)' },
    })
    .get('/his-departments', listHisDepartments, {
        detail: { summary: 'รายชื่อแผนกใน HOSxP (kskdepartment) ให้แอดมินเลือก (เฉพาะผู้ดูแลระบบ · อ่านอย่างเดียว)' },
    })
    .get('/server-metrics', getServerMetrics, {
        query: t.Object({ range: t.Optional(t.String()) }),
        detail: { summary: 'ทรัพยากรที่ backend ใช้ตามช่วงเวลา: CPU / RAM / คำขอ / OCR (เฉพาะผู้ดูแลระบบ)' },
    })
    .get('/hn-read-stats', getHnReadStats, {
        query: t.Object({ days: t.Optional(t.String()) }),
        detail: { summary: 'สถิติการอ่าน HN: อ่านไม่ติดตอน server ทำงานหนักหรือเพราะเครื่อง client (เฉพาะผู้ดูแลระบบ)' },
    })

    // ---------- MFA: OTP ทาง LINE OA หมอพร้อม ตอนเข้าระบบ ----------
    .get('/login-otp-setting', getStaffOtpSetting, {
        detail: { summary: 'สถานะโหมด OTP ตอนเข้าระบบ ความพร้อมของช่องทางส่ง และผู้ใช้คนนี้แก้ได้หรือไม่' },
    })
    .put('/login-otp-setting', setStaffOtpSetting, {
        body: t.Object({ enabled: t.Boolean() }),
        detail: { summary: 'เปิด/ปิดโหมด OTP ตอนเข้าระบบ (เฉพาะผู้ดูแลระบบ · เปิดได้เมื่อช่องทางส่ง OTP พร้อมจริง)' },
    })

    // ---------- การมองเห็นเมนูรายกลุ่ม ----------
    // ทุกคนอ่านของตัวเองได้ หน้าจอต้องรู้ว่าจะวาดเมนูไหน
    .get('/menu-access', getMyMenuAccess, {
        detail: { summary: 'กลุ่มของผู้ใช้คนนี้ และข้อยกเว้นการมองเห็นเมนูของกลุ่มนั้น' },
    })
    .get('/menu-access/matrix', getMenuMatrix, {
        detail: { summary: 'ตารางสิทธิ์เมนูทั้งหมด (เฉพาะผู้ดูแลระบบ)' },
    })
    .post('/menu-access', saveMenuAccess, {
        body: t.Object({
            items: t.Array(t.Object({
                menu_key: t.String(),
                group_key: t.String(),
                visible: t.Boolean(),
            })),
        }),
        detail: { summary: 'บันทึกการเปิด/ปิดเมนูรายกลุ่ม (เฉพาะผู้ดูแลระบบ)' },
    })
    .post('/menu-access/reset', resetMenuAccess, {
        body: t.Object({ menu_key: t.Optional(t.String()) }),
        detail: { summary: 'คืนค่าเริ่มต้นของเมนู ไม่ระบุ = ทั้งหมด (เฉพาะผู้ดูแลระบบ)' },
    });
    
