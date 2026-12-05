import { Elysia, t } from 'elysia';
import { authMiddleware } from '../middlewares/authMiddleware';
import { getIpdPatientHistoryDaily, getOpdPatientHistoryDaily, getResultInFiscalYear, getResultDepInFiscalYear, operationFollowup, getLabno, getMdroSankeyFiscalYear, getAmrPatientReport, getOpdInfectionFollowup } from '../controllers/icController';
import { getIcAnalytics, getSpecimenOrganisms } from '../controllers/icAnalyticsController';
import { getBedRisk } from '../controllers/bedRiskController';

export const icRoutes = new Elysia({ prefix: '/api/v1/ic' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['IC (Infection Control)'] } })
    .get('/ipd-patient-history-daily', getIpdPatientHistoryDaily)
    .get('/opd-patient-history-daily', getOpdPatientHistoryDaily, {
        query: t.Object({
            // ไม่ส่งมา = วันนี้ ตัวคอนโทรลเลอร์เป็นคนเติมให้ และตรวจรูปแบบ/ความยาวช่วง (ไม่เกิน 31 วัน) ซ้ำอีกชั้น
            date: t.Optional(t.String()),
            from: t.Optional(t.String()),
            to: t.Optional(t.String())
        }),
        detail: { summary: 'ผู้ป่วยนอกที่มารับบริการในช่วงวันที่เลือก (?from=&to= ไม่เกิน 31 วัน หรือ ?date= วันเดียว) และมีผลเพาะเชื้อดื้อยาย้อนหลัง 90 วันก่อนมา — หนึ่งแถวต่อการมาหนึ่งครั้ง (vn)' }
    })
    /* ช่วงเวลา: ?fy=2568 = ปีงบประมาณ พ.ศ. (ไม่ส่ง = ปีงบปัจจุบัน) หรือ ?from=YYYY-MM-DD&to=YYYY-MM-DD (ไม่เกิน 366 วัน) */
    .get('/result-in-fiscal-year', getResultInFiscalYear, { query: t.Object({ fy: t.Optional(t.String()), from: t.Optional(t.String()), to: t.Optional(t.String()) }), })
    .get('/result-dep-in-fiscal-year', getResultDepInFiscalYear, { query: t.Object({ fy: t.Optional(t.String()), from: t.Optional(t.String()), to: t.Optional(t.String()) }), })
    .post('/amr-patient-report', getAmrPatientReport, {
        body: t.Object({
            date1: t.String(),
            date2: t.String()
        }),
        detail: { summary: 'รายชื่อผู้ป่วยที่ตรวจพบเชื้อดื้อยาตามช่วงวันที่ (หนึ่งแถวคือหนึ่งผลเพาะเชื้อ)' }
    })
    .post('/opd-infection-followup', getOpdInfectionFollowup, {
        body: t.Object({
            date: t.String()
        }),
        detail: { summary: 'ผู้ป่วยนอกที่มีนัดในวันที่เลือก และยังอยู่ในช่วงเฝ้าระวังเชื้อดื้อยา 90 วัน' }
    })
    .get('/mdro-sankey-fiscal-year', getMdroSankeyFiscalYear, {
        query: t.Object({ fy: t.Optional(t.String()), from: t.Optional(t.String()), to: t.Optional(t.String()) }),
        detail: { summary: 'เส้นทางเชื้อดื้อยาตามปีงบประมาณ (?fy=พ.ศ. ไม่ส่ง = ปีปัจจุบัน) หน่วยงาน → เชื้อ → กลุ่มดื้อยา (สำหรับกราฟ Sankey)' }
    })
    .get('/bed-risk', getBedRisk, {
        query: t.Object({ ward: t.String(), months: t.Optional(t.String()) }),
        detail: { summary: 'ไทม์ไลน์เตียง + สถานะเชื้อดื้อยาของหอ (?ward=รหัสหอ&months=6/12/24/36) สำหรับวิเคราะห์ความเสี่ยงรายเตียง/รายห้อง — ไม่มี HN/AN/ชื่อ' }
    })
    .get('/analytics', getIcAnalytics, {
        query: t.Object({ fy: t.Optional(t.String()), from: t.Optional(t.String()), to: t.Optional(t.String()) }),
        detail: { summary: 'วิเคราะห์เชื้อดื้อยาตามปีงบประมาณ (?fy=พ.ศ.) รายเดือน อัตราต่อ 1,000 วันนอน ติดในโรงพยาบาล สัญญาณกลุ่มก้อน — ยอดรวมเท่านั้น' }
    })
    .get('/specimen-organisms', getSpecimenOrganisms, {
        query: t.Object({ fy: t.Optional(t.String()), from: t.Optional(t.String()), to: t.Optional(t.String()) }),
        detail: { summary: 'เชื้อที่เพาะขึ้นแยกตามสิ่งส่งตรวจ (?fy= หรือ ?from=&to=) ทั้งดื้อและไม่ดื้อยา พร้อมกลุ่มดื้อยา — ยอดรวมเท่านั้น' }
    })
    .post('/operation-followup', operationFollowup, {
        body: t.Object({
            date1: t.String(),
            date2: t.String()
        })
    })
    .get('/labno/:id', getLabno, {
        params: t.Object({
            id: t.String()
        })
    });