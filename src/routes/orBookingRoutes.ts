import { Elysia, t } from 'elysia';
import { authMiddleware } from '../middlewares/authMiddleware';
import {
    getSetup, listBookings, lookupPatient, createBooking, updateBookingAnes, cancelBooking,
    saveSetting, removeSetting, setStaffLeave, setActual, releaseBlock, getStats,
} from '../controllers/orBookingController';
import { getBoard, listDisplays, createDisplay, revokeDisplay } from '../controllers/orDisplayController';

/**
 * กระดานจอทีวีหน้าห้องผ่าตัด — แยกออกจาก authMiddleware เพราะจอไม่มี token เจ้าหน้าที่
 * (middleware ตีกลับ 401 ก่อนถึง handler) · getBoard ตรวจรหัสจอ หรือ token เจ้าหน้าที่ (typ = staff) เอง
 */
export const orBoardRoutes = new Elysia({ prefix: '/api/v1/or' })
    .get('/board', getBoard, {
        headers: t.Object({ 'x-display-key': t.Optional(t.String({ maxLength: 200 })), authorization: t.Optional(t.String()) }),
        detail: { tags: ['OR Booking'], summary: 'กระดานจอหน้าห้องผ่าตัดวันนี้ (X-Display-Key หรือเจ้าหน้าที่) · ไม่มี HN ชื่อผู้ป่วยเป็นชื่อย่อ' },
    });

/**
 * ระบบจองห้องผ่าตัด — สิทธิ์ตรวจซ้ำใน controller ทุกเส้นทาง
 * ตั้งค่า (rooms/equipment/case-types/staff/teams/blocks) แยก path ตามชนิด แต่ใช้ handler เดียวกัน
 */
export const orBookingRoutes = new Elysia({ prefix: '/api/v1/or' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['OR Booking'] } })

    .get('/setup', getSetup, { detail: { summary: 'ห้อง อุปกรณ์ ประเภทเคส บุคลากร ทีม + สิทธิ์ของผู้ใช้' } })
    .get('/bookings', listBookings, {
        query: t.Object({ from: t.String(), to: t.Optional(t.String()) }),
        detail: { summary: 'การจองที่ยังไม่ยกเลิกในช่วงวันที่ (ไม่เกิน 62 วัน)' },
    })
    .get('/patient', lookupPatient, {
        query: t.Object({ hn: t.String() }),
        detail: { summary: 'ชื่อผู้ป่วยจาก HN (HIS อ่านอย่างเดียว)' },
    })
    .post('/bookings', createBooking, {
        body: t.Object({
            room_id: t.Number(), op_date: t.String(), start_min: t.Number(), end_min: t.Number(),
            case_type_id: t.Number(), anes_type: t.Optional(t.String()), staff_ids: t.Array(t.Number()),
            team_id: t.Optional(t.Union([t.Number(), t.Null()])),
            hn: t.Optional(t.Union([t.String(), t.Null()])), patient_name: t.Optional(t.Union([t.String(), t.Null()])),
            note: t.Optional(t.Union([t.String(), t.Null()])), asa: t.Optional(t.Union([t.String(), t.Null()])),
            preop_done: t.Optional(t.Boolean()), anes_note: t.Optional(t.Union([t.String(), t.Null()])),
        }),
        detail: { summary: 'จองห้องผ่าตัด (ตรวจห้องชน อุปกรณ์ และกำลังคนซ้ำที่เซิร์ฟเวอร์)' },
    })
    .put('/bookings/:id/anes', updateBookingAnes, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ asa: t.Optional(t.Union([t.String(), t.Null()])), preop_done: t.Optional(t.Boolean()), anes_note: t.Optional(t.Union([t.String(), t.Null()])) }),
    })
    .post('/bookings/:id/cancel', cancelBooking, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ reason: t.Optional(t.String()) }),
    })
    .put('/bookings/:id/actual', setActual, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ actual_in_min: t.Union([t.Number(), t.Null()]), actual_out_min: t.Union([t.Number(), t.Null()]) }),
        detail: { summary: 'เวลาเข้า-ออกห้องจริง (เคสวันนี้หรือย้อนหลัง)' },
    })
    .get('/stats', getStats, { detail: { summary: 'ค่ากลางเวลาผ่าตัดต่อประเภทเคส (จริง/ตามจอง) 180 วันย้อนหลัง' } })
    .post('/blocks/:id/release', releaseBlock, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ date: t.String(), on: t.Boolean() }),
        detail: { summary: 'ปล่อยบล็อกห้องของวันที่ระบุให้ทุกคนจองก่อนกำหนด' },
    })
    .get('/displays', listDisplays, { detail: { summary: 'รายการจอทีวี (ผู้ดูแลห้องผ่าตัด)' } })
    .post('/displays', createDisplay, {
        body: t.Object({ name: t.String(), show_patient: t.Optional(t.Union([t.Literal('masked'), t.Literal('none')])) }),
        detail: { summary: 'สร้างรหัสจอ (คืนรหัสครั้งเดียว)' },
    })
    .post('/displays/:id/revoke', revokeDisplay, { params: t.Object({ id: t.String() }) })
    .post('/settings/:kind', saveSetting, { params: t.Object({ kind: t.String() }) })
    .delete('/settings/:kind/:id', removeSetting, { params: t.Object({ kind: t.String(), id: t.String() }) })
    .post('/staff/:id/leave', setStaffLeave, {
        params: t.Object({ id: t.String() }),
        body: t.Object({ date: t.String(), on: t.Boolean() }),
    });
