import { Elysia, t } from 'elysia';
import { authMiddleware } from '../middlewares/authMiddleware';
import {
    getNutritionMenu,
    getMeals,
    orderMenu,
    getFoodOrdersByWard,
    getFoodOrdersAddonByWard,
    updateFoodOrderAddon,
    cancelOrderMenu,
    getFoodOrderHistoryByAN,
    getNutritionAccess,
    getFoodTypeDashboard,
    getTrayLabels,
    getDailyFoodSummary,
    getDailyTypeSummary,
    receiveFoodOrders,
    approveFoodOrders
} from '../controllers/nutritionController';
import {
    listFoodItems,
    createFoodItems,
    setFoodItemActive
} from '../controllers/foodItemController';
import {
    getFoodTypePrices,
    setFoodTypePrice,
    deleteFoodTypePrice
} from '../controllers/foodPriceController';
import { getFoodPaymentSummary, getFoodPivotData } from '../controllers/foodPaymentController';
import { getMalnutritionReport } from '../controllers/malnutritionReportController';
import { getNafIcdTracking, getNafIcdDetail } from '../controllers/nafIcdController';
import { getOpdVisits, getOpdPrefill, listOpdRecords, createOpdRecord, updateOpdRecord, deleteOpdRecord, getOpdRecordByVn } from '../controllers/nutritionOpdController';
import { getNafSummary, getNafByAN, createNaf, updateNaf, deleteNaf, getNafHisVitals } from '../controllers/nafController';

export const nutritionRoutes = new Elysia({ prefix: '/api/v1/nutrition' })
    .use(authMiddleware)
    .guard({ detail: { tags: ['Nutrition'] } })
    .get('/menu', getNutritionMenu)
    .get('/meals', getMeals)
    .post('/order-menu', orderMenu, {
        body: t.Array(t.Object({
            admission_list_id: t.Number(),
            an: t.String(),
            ward: t.String(),
            order_date: t.String(),
            meal: t.Number(),
            food_item_id: t.Number(),
            request_by: t.String(),
            addon: t.Optional(t.Union([t.String(), t.Null()]))
        }))
    })
    .post('/food-orders-by-ward', getFoodOrdersByWard, {
        body: t.Object({
            ward: t.String(),
            date: t.String()
        })
    })
    .post('/food-orders-addon-by-ward', getFoodOrdersAddonByWard, {
        body: t.Object({
            ward: t.String(),
            date: t.String(),
            meal: t.Number()
        })
    })
    .patch('/update-food-orders-addon', updateFoodOrderAddon, {
        body: t.Object({
            ward: t.String(),
            date: t.String(),
            meal: t.Number(),
            orders: t.Array(t.Object({
                food_order_id: t.Number(),
                addon: t.Optional(t.Union([t.String(), t.Null()]))
            }))
        })
    })
    .post('/food-order-history', getFoodOrderHistoryByAN, {
        body: t.Object({
            an: t.String(),
            days: t.Optional(t.Number())
        }),
        detail: { summary: 'ประวัติการสั่งอาหารรายผู้ป่วย ย้อนหลังตามจำนวนวันที่ระบุ (ค่าเริ่มต้น 7 วัน)' }
    })
    .post('/cancel-order-menu', cancelOrderMenu, {
        body: t.Array(t.Object({
            food_order_id: t.Number(),
            reason: t.Optional(t.Union([t.String(), t.Null()]))
        })),
        detail: { summary: 'ยกเลิกรายการสั่งอาหาร (ทำเครื่องหมาย ไม่ลบแถว เก็บชื่อผู้ยกเลิกและเหตุผลไว้)' }
    })
    .get('/access', getNutritionAccess, {
        detail: { summary: 'สิทธิ์งานโภชนาการของผู้ใช้ที่ล็อกอินอยู่ ใช้ตัดสินว่าจะแสดงเมนูไหม' }
    })
    .post('/daily-summary', getDailyFoodSummary, {
        body: t.Object({ date: t.String() }),
        detail: { summary: 'สรุปรายการอาหารประจำวัน แยกตามมื้อ หอผู้ป่วย และเมนู' }
    })
    .post('/daily-type-summary', getDailyTypeSummary, {
        body: t.Object({ date: t.String() }),
        detail: { summary: 'สรุปยอดการสั่งอาหารประจำวัน แยกตามหอผู้ป่วย มื้อ และประเภทห้อง (สามัญ / พิเศษ / VIP)' }
    })
    .post('/food-type-dashboard', getFoodTypeDashboard, {
        body: t.Object({ date1: t.String(), date2: t.String() }),
        detail: { summary: 'สรุปยอดอาหารตามประเภทห้อง ชนิดอาหาร มื้อ วัน และหอผู้ป่วย สำหรับแดชบอร์ดงานโภชนาการ' }
    })
    .post('/tray-labels', getTrayLabels, {
        body: t.Object({
            date: t.String(),
            meal: t.Number(),
            ward: t.Optional(t.Union([t.String(), t.Null()]))
        }),
        detail: { summary: 'รายการสำหรับพิมพ์ฉลากติดถาดอาหาร เรียงตามหอผู้ป่วยและเตียง' }
    })
    .post('/approve-orders', approveFoodOrders, {
        body: t.Object({
            ward: t.String(),
            date: t.String(),
            meal: t.Number(),
            undo: t.Optional(t.Boolean())
        }),
        detail: { summary: 'อนุมัติรายการอาหารให้ส่งต่อบริษัทผู้รับจ้าง รายหอต่อมื้อ (undo = ถอนการอนุมัติ)' }
    })
    .post('/receive-orders', receiveFoodOrders, {
        body: t.Object({
            ward: t.String(),
            date: t.String(),
            meal: t.Number(),
            undo: t.Optional(t.Boolean())
        }),
        detail: { summary: 'งานโภชนาการรับรายการอาหารรายหอผู้ป่วยต่อมื้อ (undo = ถอนการรับ)' }
    })
    /* แบบประเมินภาวะโภชนาการ NAF — 3 ครั้งต่อ AN · คะแนนคิดที่ server */
    .post('/naf/summary', getNafSummary, {
        body: t.Object({ ans: t.Array(t.String(), { maxItems: 500 }) }),
        detail: { summary: 'สรุปการประเมิน NAF ของรายชื่อ AN (ครั้งที่ คะแนน ระดับ A/B/C) สำหรับหน้าทะเบียน' }
    })
    .get('/naf-his-vitals/:an', getNafHisVitals, {
        detail: { summary: 'น้ำหนัก ส่วนสูง BMI ล่าสุดจาก HIS (opdscreen ของ visit ที่ผูกกับ AN) สำหรับเติมฟอร์ม NAF' }
    })
    .get('/naf/:an', getNafByAN, {
        detail: { summary: 'แบบประเมิน NAF ทั้งหมดของ AN (ไม่เกิน 3 ครั้ง)' }
    })
    .post('/naf', createNaf, {
        body: t.Record(t.String(), t.Unknown()),
        detail: { summary: 'บันทึกการประเมิน NAF ครั้งถัดไปของ AN (server เลือกครั้งที่ให้ ครบ 3 ครั้งแล้ว = 409)' }
    })
    .put('/naf/:id', updateNaf, {
        body: t.Record(t.String(), t.Unknown()),
        detail: { summary: 'แก้ไขการประเมิน NAF (คิดคะแนนใหม่ที่ server)' }
    })
    .delete('/naf/:id', deleteNaf, {
        body: t.Object({ reason: t.String({ minLength: 1, maxLength: 500 }) }),
        detail: { summary: 'ลบการประเมิน NAF (ทำเครื่องหมาย พร้อมเหตุผล)' }
    })
    /* แบบบันทึก OPD งานโภชนาการ — 1 ใบต่อ visit · ข้อมูลตั้งต้นจาก HIS */
    .get('/opd/visits', getOpdVisits, {
        query: t.Object({ hn: t.String({ maxLength: 20 }), date: t.String() }),
        detail: { summary: 'visit ของ HN ในวันที่เลือก (จาก HIS) พร้อมบอกว่า visit ไหนบันทึกแล้ว' }
    })
    .get('/opd/prefill/:vn', getOpdPrefill, {
        detail: { summary: 'ข้อมูลตั้งต้นจาก HIS ของ visit: ชื่อ อายุ นน. ส่วนสูง BMI BP ชีพจร Dx คลินิก ค่าแลปล่าสุด 180 วัน โรคประจำตัวจาก ICD-10 2 ปี' }
    })
    .get('/opd/records', listOpdRecords, {
        query: t.Object({ from: t.String(), to: t.String() }),
        detail: { summary: 'บันทึก OPD งานโภชนาการตามช่วงวันที่มารับบริการ (ไม่เกิน 366 วัน)' }
    })
    .get('/opd/records/by-vn/:vn', getOpdRecordByVn, {
        detail: { summary: 'บันทึก OPD งานโภชนาการของ visit (ถ้ามี)' }
    })
    .post('/opd/records', createOpdRecord, {
        body: t.Record(t.String(), t.Unknown()),
        detail: { summary: 'บันทึก OPD งานโภชนาการ (1 ใบต่อ visit ซ้ำ = 409)' }
    })
    .put('/opd/records/:id', updateOpdRecord, {
        body: t.Record(t.String(), t.Unknown()),
        detail: { summary: 'แก้ไขบันทึก OPD งานโภชนาการ' }
    })
    .delete('/opd/records/:id', deleteOpdRecord, {
        body: t.Object({ reason: t.String({ minLength: 1, maxLength: 500 }) }),
        detail: { summary: 'ลบบันทึก OPD งานโภชนาการ (ทำเครื่องหมาย พร้อมเหตุผล)' }
    })
    .post('/naf-icd/tracking', getNafIcdTracking, {
        body: t.Object({
            date_from: t.String(),
            date_to: t.String(),
            basis: t.Optional(t.Union([t.Literal('naf'), t.Literal('dch')])),
            wards: t.Optional(t.Array(t.String(), { maxItems: 100 }))
        }),
        detail: { summary: 'Dashboard ผลงานโภชนาการ: ผล NAF และการลงรหัส ICD-10 E40–E46: รายผู้ป่วยที่มี NAF (basis naf = ประเมินครั้งแรกในช่วง, dch = จำหน่ายใน HIS ในช่วง ไม่เกิน 366 วัน) พร้อมสถานะรหัสใน HIS สรุปรายเดือน/รายหอ (wards = หอของ NAF ครั้งล่าสุด · อ่านอย่างเดียว)' }
    })
    .get('/naf-icd/:an', getNafIcdDetail, {
        detail: { summary: 'รายละเอียดรายคน: NAF ทุกครั้ง (คะแนนรายข้อ) · รหัสวินิจฉัยทั้งหมดใน HIS · สถานะการลงรหัส' }
    })
    .post('/malnutrition-report', getMalnutritionReport, {
        body: t.Object({
            date1: t.String(),
            date2: t.String(),
            basis: t.Optional(t.Union([t.Literal('dch'), t.Literal('reg')]))
        }),
        detail: { summary: 'รายงานการคัดกรองและประเมินโภชนาการ: ผู้ป่วยในที่มีรหัส ICD-10 E40–E46 ใน HIS (basis dch = จำหน่ายในช่วง, reg = รับไว้ในช่วง ไม่เกิน 366 วัน) พร้อมผลคัดกรองแรกรับของพยาบาล แยกตามหอผู้ป่วยได้' }
    })
    .get('/food-items', listFoodItems, {
        detail: { summary: 'ทะเบียนเมนูอาหารทั้งหมด รวมที่ปิดใช้งานแล้ว พร้อมยอดการสั่ง' }
    })
    .post('/food-items', createFoodItems, {
        body: t.Object({
            food_name: t.String(),
            classes: t.Array(t.String(), { minItems: 1 }),
            diet_category_ids: t.Optional(t.Array(t.Number(), { maxItems: 10 }))
        }),
        detail: { summary: 'เพิ่มเมนูอาหาร สร้างหนึ่งแถวต่อหนึ่งประเภทห้องที่เลือก (สามัญ / พิเศษ / VIP)' }
    })
    .post('/food-payment', getFoodPaymentSummary, {
        body: t.Object({ date1: t.String(), date2: t.String() }),
        detail: { summary: 'ยอดเงินที่ต้องจ่ายบริษัทผู้รับจ้างทำอาหาร ตามช่วงวันที่และราคาตามสัญญา' }
    })
    .post('/food-pivot', getFoodPivotData, {
        body: t.Object({ date1: t.String(), date2: t.String() }),
        detail: { summary: 'ข้อมูลดิบสำหรับตารางไขว้ หอผู้ป่วย × มื้อ × ประเภท × วัน (นับเป็นจำนวนมื้อ)' }
    })
    .post('/food-type-prices', getFoodTypePrices, {
        body: t.Optional(t.Object({ as_of: t.Optional(t.String()) })),
        detail: { summary: 'ราคาอาหารตามประเภทห้อง ณ วันที่อ้างอิง พร้อมประวัติราคาทั้งหมด' }
    })
    .put('/food-type-prices', setFoodTypePrice, {
        body: t.Object({
            food_type_price_id: t.Optional(t.Union([t.Number(), t.Null()])),
            food_type_id: t.Number(),
            price_per_day: t.Number(),
            effective_from: t.String(),
            effective_to: t.Optional(t.Union([t.String(), t.Null()])),
            meals_per_day: t.Optional(t.Number()),
            contract_note: t.Optional(t.Union([t.String(), t.Null()])),
            vendor_id: t.Optional(t.Union([t.Number(), t.Null()]))
        }),
        detail: { summary: 'เพิ่มหรือแก้ไขสัญญาราคาอาหาร ส่ง food_type_price_id = แก้ไขฉบับนั้น (เฉพาะผู้ดูแลระบบ)' }
    })
    .delete('/food-type-prices', deleteFoodTypePrice, {
        body: t.Object({ food_type_price_id: t.Number() }),
        detail: { summary: 'ลบรายการราคาออกจากประวัติ ใช้แก้กรณีบันทึกผิด (เฉพาะผู้ดูแลระบบ)' }
    })
    .patch('/food-items/active', setFoodItemActive, {
        body: t.Object({
            food_item_id: t.Number(),
            is_active: t.Boolean()
        }),
        detail: { summary: 'เปิด/ปิดการใช้งานเมนูอาหาร (ไม่ลบแถว เพราะรายการสั่งย้อนหลังอ้างถึงอยู่)' }
    })
