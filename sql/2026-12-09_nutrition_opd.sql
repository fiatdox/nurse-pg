-- แบบบันทึก OPD งานโภชนาการ (ให้คำปรึกษาด้านโภชนาการผู้ป่วยนอก)
-- ฐานข้อมูล: nurse · รันซ้ำได้
--
-- 1 visit (vn) มีบันทึกได้ 1 ใบ (ใบที่ลบแล้วไม่นับ)
-- ข้อมูลตั้งต้นดึงจาก HIS ตอนสร้าง (น้ำหนัก ส่วนสูง BP ชีพจร Dx คลินิก ค่าแลป) แล้วผู้บันทึกแก้ได้
--
-- underlying (jsonb) = โรคประจำตัวที่เลือก เช่น ["ht","dlp","dmt2","ckd"]
--   ht · dlp · dmt1 · dmt2 · ckd · heart · gout · other (ระบุใน underlying_other)
-- labs (jsonb) = ค่าแลปล่าสุดก่อน/วันที่มา เช่น
--   {"hba1c":{"value":"7.2","date":"2026-11-20","item":"HbA1C(DM)"},"fbs":{...},"tg":{...},...}
--   คีย์: hba1c fbs tg ldl chol hdl egfr bun cr uric ast alt

BEGIN;

CREATE TABLE IF NOT EXISTS nutrition_opd_records (
    id                bigserial PRIMARY KEY,
    visit_date        date         NOT NULL,
    vn                varchar(20)  NOT NULL,
    hn                varchar(20)  NOT NULL,
    patient_name      varchar(200),
    sex               varchar(10),
    age_y             smallint     CHECK (age_y BETWEEN 0 AND 150),
    weight_kg         numeric(5,1) CHECK (weight_kg BETWEEN 0.5 AND 400),
    height_cm         numeric(5,1) CHECK (height_cm BETWEEN 30 AND 250),
    bmi               numeric(4,1),
    underlying        jsonb        NOT NULL DEFAULT '[]'::jsonb,
    underlying_other  varchar(500),
    dx                text,
    clinic            varchar(200),
    bp_s              smallint     CHECK (bp_s BETWEEN 30 AND 300),
    bp_d              smallint     CHECK (bp_d BETWEEN 10 AND 200),
    pulse             smallint     CHECK (pulse BETWEEN 10 AND 300),
    labs              jsonb        NOT NULL DEFAULT '{}'::jsonb,
    counseling        text,
    staff_id          varchar(50),
    staff_name        varchar(200),
    created_at        timestamp    NOT NULL DEFAULT now(),
    created_by        varchar(100),
    updated_at        timestamp    NOT NULL DEFAULT now(),
    updated_by        varchar(100),
    is_deleted        boolean      NOT NULL DEFAULT false,
    deleted_reason    varchar(500)
);
COMMENT ON TABLE nutrition_opd_records IS 'แบบบันทึก OPD งานโภชนาการ 1 ใบต่อ visit (vn)';

CREATE UNIQUE INDEX IF NOT EXISTS uq_nutrition_opd_vn
    ON nutrition_opd_records (vn) WHERE NOT is_deleted;
CREATE INDEX IF NOT EXISTS idx_nutrition_opd_date
    ON nutrition_opd_records (visit_date DESC) WHERE NOT is_deleted;

COMMIT;
