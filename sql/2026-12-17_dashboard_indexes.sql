-- index สำหรับ Dashboard ที่เลือกช่วงยาว / ข้อมูลสะสมหลายปี
-- ฐานข้อมูล: nurse · รันซ้ำได้ (IF NOT EXISTS) · ไม่มีข้อมูลตัวอย่าง
--
-- ตอนสร้างไฟล์ (17 ธ.ค. 2569) ตารางยังเล็ก (rx_orders ~7 พันแถว, rx_order_events ~6 หมื่นแถว) สร้างได้ในไม่กี่วินาที
-- ถ้าจะรันตอนข้อมูลใหญ่แล้วและไม่อยากล็อกการเขียนระหว่างสร้าง ให้รันทีละบรรทัดแบบ CREATE INDEX CONCURRENTLY
-- (CONCURRENTLY ใช้ใน transaction / หลายคำสั่งในครั้งเดียวไม่ได้)

-- 1) Dashboard ใบสั่งยา: กรองช่วงวันที่ส่งโดยไม่เลือกหอ (index เดิมขึ้นต้นด้วย status / ward)
CREATE INDEX IF NOT EXISTS idx_rx_orders_submitted_at ON rx_orders (submitted_at);

-- 2) Dashboard ใบสั่งยา: นับ consult / แก้ HN / เปลี่ยนช่องรับยา / เปิดดูไฟล์ ของใบในช่วง
--    (เดิมอ่าน events ทั้งตารางเพื่อหา action เหล่านี้)
CREATE INDEX IF NOT EXISTS idx_rx_events_action_order ON rx_order_events (action, rx_order_id)
    WHERE action IN ('consult', 'edit_hn', 'set_pickup_slot', 'view_file');

-- 3) admission_list: ผู้ป่วยในช่วง (คุณภาพ IPD, แผลกดทับ, อัตรากำลัง: ยอดผู้ป่วย/รับใหม่/จำหน่าย)
CREATE INDEX IF NOT EXISTS idx_admission_list_ward_reg ON admission_list (ward, reg_datetime);
CREATE INDEX IF NOT EXISTS idx_admission_list_discharge ON admission_list (discharge_datetime);

-- 4) Dashboard NAF ↔ ICD-10: คัด AN ที่ประเมินในช่วงก่อน แล้วค่อยหาครั้งแรก
CREATE INDEX IF NOT EXISTS idx_naf_assess_datetime ON nutrition_naf_assessments (assess_datetime) WHERE NOT is_deleted;
CREATE INDEX IF NOT EXISTS idx_naf_an ON nutrition_naf_assessments (an) WHERE NOT is_deleted;

-- 5) Dashboard บันทึกการพยาบาล / คุณภาพ IPD
CREATE INDEX IF NOT EXISTS idx_care_plans_created_at ON nursing_care_plans (created_at);
CREATE INDEX IF NOT EXISTS idx_focus_records_datetime ON nursing_focus_records (record_datetime);
CREATE INDEX IF NOT EXISTS idx_rrt_calls_trigger_at ON nursing_rrt_calls (trigger_at) WHERE NOT is_deleted;

-- NSTE-CARE (รวมเทียบหลายปี) ใช้ index เดิมได้ครบ: nste_cases (visit_date) · nste_steps (case_id, step_code) · nste_consult_forms (case_id)
