import { Elysia, t } from 'elysia';
import { authMiddleware } from '../middlewares/authMiddleware';
import {
    getNsteAccess, nsteAnalytics, nsteAnalyticsYears, listNsteCandidates, previewNsteCandidate, listNsteCases, openNsteCase, ackNsteCase, setNsteCaseStatus, getNsteCase, saveNsteStep, saveNsteConsult,
} from '../controllers/nsteController';
import { listTaskMembers, searchStaffForTask, addTaskMember, removeTaskMember } from '../controllers/specialTaskController';

/** งานเฉพาะกิจ: NSTE-CARE (ติดตามผู้ป่วยเจ็บหน้าอก/NSTE-ACS F1–F12) */
export const nsteRoutes = new Elysia({ prefix: '/api/v1/nste' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['NSTE-CARE'] } })
    .get('/access', getNsteAccess, {
        detail: { summary: 'สิทธิ์ของผู้ใช้ (พยาบาล / Case Manager / แอดมิน) และรหัสสาเหตุความล่าช้า D01–D99' },
    })
    .get('/candidates', listNsteCandidates, {
        query: t.Object({ date: t.Optional(t.String()), from: t.Optional(t.String()), to: t.Optional(t.String()) }),
        detail: { summary: 'visit ในวันที่ (date) หรือช่วงวัน (from/to ไม่เกิน 31 วัน) ที่สั่ง hs Troponin I (OPD/ER) หรือได้รหัส R07.4/I20.0/I21.4 — เสนอให้เปิดเคส (พยาบาล/CM)' },
    })
    .get('/candidates/:vn', previewNsteCandidate, {
        params: t.Object({ vn: t.String({ pattern: '^[0-9]{1,20}$' }) }),
        detail: { summary: 'ดูข้อมูลจาก HIS ของผู้ป่วยที่เข้าเกณฑ์ก่อนเปิดเคส (อ่านอย่างเดียว ไม่สร้างเคส)' },
    })
    .get('/cases', listNsteCases, {
        query: t.Object({ from: t.String(), to: t.String(), status: t.Optional(t.String()) }),
        detail: { summary: 'รายการเคสตามวันที่มา (ไม่เกิน 366 วัน) พร้อมสถานะ F1–F12' },
    })
    .get('/analytics', nsteAnalytics, {
        query: t.Object({ from: t.String(), to: t.String() }),
        detail: { summary: 'Dashboard: ช่วงเวลาของทุกช่วงในเส้นทางผู้ป่วย เวลาในแต่ละขั้น F รหัสล่าช้า และการดูแลตามแนวทาง (หนึ่งแถวต่อเคส ไม่เกิน 366 วัน)' },
    })
    .get('/analytics/years', nsteAnalyticsYears, {
        query: t.Object({ years: t.Optional(t.String({ pattern: '^[0-9]{1,2}$' })) }),
        detail: { summary: 'Dashboard เทียบหลายปีงบประมาณ: สรุปรายเดือน/รายปี (2–10 ปี · ข้อมูลในระบบ NSTE-CARE อย่างเดียว ไม่เรียก HIS)' },
    })
    .post('/cases', openNsteCase, {
        body: t.Object({ vn: t.String({ maxLength: 20 }) }),
        detail: { summary: 'เปิดเคสจาก VN (1 VN = 1 เคส) · F1 เสร็จทันที เวลาเปิด = เวลาแจ้งเตือน' },
    })
    .get('/cases/:id', getNsteCase, {
        detail: { summary: 'เคสเดียว: ทุกขั้น + ข้อมูลจาก HIS (Troponin ยา Echo Admit Refer นัด ติดตาม 30 วัน) + ตัวชี้วัด' },
    })
    .post('/cases/:id/ack', ackNsteCase, {
        detail: { summary: 'Case Manager รับเคส (Alert-to-Acknowledge)' },
    })
    .post('/cases/:id/status', setNsteCaseStatus, {
        body: t.Object({ action: t.String(), note: t.Optional(t.String({ maxLength: 500 })) }),
        detail: { summary: 'ปิด (close) / ยกเลิก (cancel ต้องมีเหตุผล) / เปิดอีกครั้ง (reopen) — Case Manager' },
    })
    .put('/cases/:id/steps/:code', saveNsteStep, {
        body: t.Object({
            status: t.String(),
            started_at: t.Optional(t.Union([t.String(), t.Null()])),
            finished_at: t.Optional(t.Union([t.String(), t.Null()])),
            delay_code: t.Optional(t.Union([t.String(), t.Null()])),
            delay_note: t.Optional(t.Union([t.String({ maxLength: 300 }), t.Null()])),
            data: t.Optional(t.Record(t.String(), t.Any())),
            version: t.Optional(t.Number()),
        }),
        detail: { summary: 'บันทึกขั้น F1–F12 (F1–F3 พยาบาล/CM · F4–F12 CM) · ตรวจตัวเลือกตามนิยาม · version กันเขียนทับ' },
    })
    .put('/cases/:id/consult', saveNsteConsult, {
        body: t.Object({
            data: t.Record(t.String(), t.Any()),
            version: t.Number(),
        }),
        detail: { summary: 'แบบบันทึกการให้คำปรึกษา-ผลการทำหัตถการ (1 เคส 1 ฉบับ · CM) · version 0 = ฉบับแรก · version กันเขียนทับ' },
    });

/** ผู้รับผิดชอบงานเฉพาะกิจ (เช่น Case Manager) — เฉพาะผู้ดูแลระบบ */
export const specialTaskRoutes = new Elysia({ prefix: '/api/v1/special-tasks' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['Special tasks'] } })
    .get('/members', listTaskMembers, {
        query: t.Object({ task: t.String() }),
        detail: { summary: 'รายชื่อผู้รับผิดชอบของงาน (รวมที่เอาออกแล้ว) — แอดมิน' },
    })
    .get('/staff-search', searchStaffForTask, {
        query: t.Object({ q: t.String({ maxLength: 50 }) }),
        detail: { summary: 'ค้นบุคลากรจากทะเบียน (ชื่อ/username) — แอดมิน' },
    })
    .post('/members', addTaskMember, {
        body: t.Object({ task: t.String(), username: t.String({ maxLength: 100 }) }),
        detail: { summary: 'เพิ่ม/เปิดใช้ผู้รับผิดชอบ (ชื่ออ่านจากทะเบียนเอง) — แอดมิน' },
    })
    .post('/members/remove', removeTaskMember, {
        body: t.Object({ member_id: t.Number() }),
        detail: { summary: 'เอาออก (ปิดใช้งาน ไม่ลบประวัติ) — แอดมิน' },
    });
