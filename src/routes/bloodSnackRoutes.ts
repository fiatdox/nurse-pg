import { Elysia, t } from 'elysia';
import { authMiddleware } from '../middlewares/authMiddleware';
import { listBloodSnack, saveBloodSnack, cancelBloodSnack } from '../controllers/bloodSnackController';

/** ค่าของว่างผู้บริจาคโลหิต — นักเทคนิคการแพทย์ลงจำนวนชุดรายวัน เข้าใบเบิกค่าอาหารตามสัญญา */
export const bloodSnackRoutes = new Elysia({ prefix: '/api/v1/blood-snack' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['Blood donor snack'] } })
    .get('/usage', listBloodSnack, {
        query: t.Object({ date1: t.String(), date2: t.String() }),
        detail: { summary: 'รายการจำนวนชุดของว่างผู้บริจาคโลหิตในช่วงวันที่ (รวมที่ยกเลิก) + ประเภท/ราคาต่อชุดตามสัญญา + สิทธิ์บันทึก' },
    })
    .put('/usage', saveBloodSnack, {
        body: t.Object({
            usage_id: t.Optional(t.Union([t.Number(), t.Null()])),
            food_type_id: t.Number(),
            use_date: t.String(),
            quantity: t.Number(),
            place: t.Optional(t.Union([t.String(), t.Null()])),
            note: t.Optional(t.Union([t.String(), t.Null()])),
        }),
        detail: { summary: 'เพิ่ม/แก้ไขจำนวนชุดที่ใช้ (กลุ่มเทคนิคการแพทย์หรือแอดมิน · ย้อนหลังไม่เกิน 62 วัน ยกเว้นแอดมิน)' },
    })
    .post('/usage/cancel', cancelBloodSnack, {
        body: t.Object({ usage_id: t.Number(), reason: t.String() }),
        detail: { summary: 'ยกเลิกรายการ (ไม่ลบแถว ต้องมีเหตุผล)' },
    });
