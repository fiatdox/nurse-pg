-- แบบประเมินภาวะโภชนาการ NUTRITION ALERT FORM (NAF) SD-IM-003.080
-- ฐานข้อมูล: nurse · รันซ้ำได้
--
-- 1 admit (AN) ประเมินได้ 3 ครั้ง (round 1–3) ตามช่อง "คะแนนครั้งที่ 1/2/3" บนฟอร์มกระดาษ
-- คะแนนรายข้อและคะแนนรวมคำนวณที่ server จากคำตอบ ไม่เชื่อค่าที่ส่งมา
--   0–5 = A (Normal–Mild malnutrition) · 6–10 = B (Moderate) · ≥ 11 = C (Severe)
--
-- answers (jsonb) = คำตอบที่เลือก เช่น
--   {"weight_method":"standing","shape":"thin","weight_change":"decreased","food_type":"soft",
--    "food_amount":"less","swallow":["choking"],"gi":["normal"],"eating":["nausea"],"access":"some_help",
--    "diseases":["dm","ckd_esrd"],"disease_other_3":null,"disease_other_6":null}
-- items (jsonb)   = คะแนนรายข้อ เช่น {"weight_method":1,"bmi":0,"albumin":null,"tlc":null,"shape":1,...,"disease":6}

BEGIN;

CREATE TABLE IF NOT EXISTS nutrition_naf_assessments (
    id                bigserial PRIMARY KEY,
    an                varchar(20)  NOT NULL,
    hn                varchar(20),
    ward_code         varchar(20),
    ward_name         varchar(200),
    round             smallint     NOT NULL CHECK (round BETWEEN 1 AND 3),
    assess_datetime   timestamp    NOT NULL,
    info_source       varchar(20)  CHECK (info_source IN ('patient', 'relative', 'other')),
    info_source_other varchar(200),
    initial_diagnosis text,
    height_method     varchar(20)  CHECK (height_method IN ('height', 'length', 'arm_span', 'reported')),
    height_cm         numeric(5,1) CHECK (height_cm BETWEEN 30 AND 250),
    weight_kg         numeric(5,1) CHECK (weight_kg BETWEEN 0.5 AND 400),
    bmi               numeric(4,1),
    albumin_gdl       numeric(3,1) CHECK (albumin_gdl BETWEEN 0 AND 9.9),
    tlc               integer      CHECK (tlc BETWEEN 0 AND 100000),
    answers           jsonb        NOT NULL DEFAULT '{}'::jsonb,
    items             jsonb        NOT NULL DEFAULT '{}'::jsonb,
    total_score       smallint     NOT NULL,
    naf_level         char(1)      NOT NULL CHECK (naf_level IN ('A', 'B', 'C')),
    note              text,
    staff_id          varchar(50),
    nurse_name        varchar(200),
    created_at        timestamp    NOT NULL DEFAULT now(),
    created_by        varchar(100),
    updated_at        timestamp    NOT NULL DEFAULT now(),
    updated_by        varchar(100),
    is_deleted        boolean      NOT NULL DEFAULT false,
    deleted_reason    varchar(500)
);
COMMENT ON TABLE nutrition_naf_assessments IS 'แบบประเมินภาวะโภชนาการ NAF (SD-IM-003.080) ไม่เกิน 3 ครั้งต่อ AN';

-- ครั้งที่เดียวกันของ AN เดียวกันมีได้ใบเดียว (ใบที่ลบแล้วไม่นับ)
CREATE UNIQUE INDEX IF NOT EXISTS uq_naf_an_round
    ON nutrition_naf_assessments (an, round) WHERE NOT is_deleted;
CREATE INDEX IF NOT EXISTS idx_naf_ward_time
    ON nutrition_naf_assessments (ward_code, assess_datetime DESC) WHERE NOT is_deleted;

COMMIT;
