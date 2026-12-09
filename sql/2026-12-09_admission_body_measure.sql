-- น้ำหนัก ส่วนสูง ตอนรับผู้ป่วย (หน้า /ipd/register) ให้งานโภชนาการใช้ต่อ (NAF, SPENT, BMI)
-- ฐานข้อมูล: nurse · รันซ้ำได้
--
-- body_measure_source: ที่มาของค่า
--   measured  = พยาบาลชั่ง/วัดเอง
--   his       = เติมจากซักประวัติใน HIS (opdscreen) แล้วกดบันทึก
--   carried   = ยกมาจากการรับเข้าหอก่อนหน้าของ AN เดียวกัน (รับย้าย)
--   reported  = ผู้ป่วย/ญาติบอก
-- ยังไม่รันไฟล์นี้ = หน้าลงทะเบียนบันทึกได้ตามเดิม แค่ไม่เก็บน้ำหนัก/ส่วนสูง

BEGIN;

ALTER TABLE admission_list ADD COLUMN IF NOT EXISTS weight_kg numeric(5,1);
ALTER TABLE admission_list ADD COLUMN IF NOT EXISTS height_cm numeric(5,1);
ALTER TABLE admission_list ADD COLUMN IF NOT EXISTS body_measure_source varchar(20);

ALTER TABLE admission_list DROP CONSTRAINT IF EXISTS chk_admission_weight;
ALTER TABLE admission_list ADD CONSTRAINT chk_admission_weight CHECK (weight_kg IS NULL OR weight_kg BETWEEN 0.3 AND 400);
ALTER TABLE admission_list DROP CONSTRAINT IF EXISTS chk_admission_height;
ALTER TABLE admission_list ADD CONSTRAINT chk_admission_height CHECK (height_cm IS NULL OR height_cm BETWEEN 20 AND 250);
ALTER TABLE admission_list DROP CONSTRAINT IF EXISTS chk_admission_body_source;
ALTER TABLE admission_list ADD CONSTRAINT chk_admission_body_source
    CHECK (body_measure_source IS NULL OR body_measure_source IN ('measured', 'his', 'carried', 'reported'));

COMMENT ON COLUMN admission_list.weight_kg IS 'น้ำหนักแรกรับ (กก.) ใช้คิด BMI ในแบบคัดกรอง/ประเมินโภชนาการ';
COMMENT ON COLUMN admission_list.height_cm IS 'ส่วนสูงแรกรับ (ซม.)';

COMMIT;
