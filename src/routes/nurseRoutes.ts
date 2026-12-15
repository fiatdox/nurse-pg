import { Elysia, t } from 'elysia';
import { authMiddleware } from '../middlewares/authMiddleware';
import {
    addNurseSchedule,
    getNurseScheduleDetail,
    deleteNurseSchedule,
    getNurseSchedule,
    getNurseShiftTypes,
    getNurseScheduleByDate,
    getStaffOnDutyByDate
} from '../controllers/nurseController';
import { getFTEByWard } from '../controllers/fteController';
import { getFteCell, setFteCell } from '../controllers/fteCellController';
import { generateSchedule } from '../controllers/autoScheduleController';

export const nurseRoutes = new Elysia({ prefix: '/api/v1/nurse' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['Nurse'] } })
    .get('/nurse-shift-types', getNurseShiftTypes)
    .get('/schedule', getNurseSchedule, {
        query: t.Object({
            ward: t.String(),
            month: t.String()
        })
    })
    .post('/nurse-schedules', addNurseSchedule, {
        body: t.Array(t.Object({
            staff_id: t.Number(),
            shift_date: t.String(),
            shift_code: t.String(),
            ward: t.String(),
            nurse_shift_type_id: t.Optional(t.Union([t.Number(), t.Null()])),
            created_by: t.Optional(t.Union([t.String(), t.Number(), t.Null()])),
            updated_by: t.Optional(t.Union([t.String(), t.Number(), t.Null()]))
        }))
    })
    .post('/nurse-schedule-detail', getNurseScheduleDetail, {
        body: t.Object({
            ward: t.String(),
            shift_date: t.String(),
            staff_id: t.Number(),
            shift_code: t.Optional(t.String())
        })
    })
    .post('/nurse-schedule-by-date', getNurseScheduleByDate, {
        body: t.Object({
            ward: t.String(),
            date: t.String()
        })
    })
    .delete('/nurse-schedules-delete', deleteNurseSchedule, {
        body: t.Array(t.Union([
            t.Number(),
            t.Object({ shift_assignment_id: t.Number() })
        ]))
    })
    /**
     * จัดเวรอัตโนมัติ — คืน "ร่าง" ไม่เขียนฐานข้อมูล
     * หน้าจอต้องให้คนตรวจแล้วบันทึกผ่าน /nurse-schedules เอง
     */
    .post('/auto-schedule', generateSchedule, {
        body: t.Object({
            ward: t.String(),
            month: t.String()
        }),
        detail: { summary: 'สร้างร่างตารางเวรจากอัตรากำลังที่ตั้งไว้ (ไม่บันทึก)' }
    })
    .post('/staff-on-duty', getStaffOnDutyByDate, {
        body: t.Object({
            ward: t.String(),
            date: t.String()
        })
    })
    .post('/fte-by-ward', getFTEByWard, {
        body: t.Object({
            ward: t.String(),
            month: t.String()
        })
    })
    /** หน้า FTE: กดช่องจำนวนคนแล้วเลือกคนลงเวรได้ทันที */
    .post('/fte-cell', getFteCell, {
        body: t.Object({ ward: t.String(), date: t.String(), position: t.String() }),
        detail: { summary: 'รายชื่อเจ้าหน้าที่ของหน่วยตามตำแหน่ง และเวรของทุกคนในวันนั้น' }
    })
    .put('/fte-cell', setFteCell, {
        body: t.Object({
            ward: t.String(), date: t.String(), shift_code: t.String(), position: t.String(),
            staff_ids: t.Array(t.Number(), { maxItems: 100 })
        }),
        detail: { summary: 'กำหนดรายชื่อคนในช่องเวร x ตำแหน่ง x ชนิด OT ของวันหนึ่ง' }
    });
