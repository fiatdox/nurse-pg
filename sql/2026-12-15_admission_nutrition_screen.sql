-- คัดกรองภาวะโภชนาการตอนรับเข้า (หน้า ลงทะเบียนรับเข้า → น้ำหนัก ส่วนสูง)
-- ฐานข้อมูล: nurse · รันซ้ำได้
--
-- 1 AN = 1 แถว: บังคับตอบครั้งแรกที่รับเป็นผู้ป่วยใน · รับย้ายหอ (AN เดิม) ดึงคำตอบเดิมมาแสดง ไม่ต้องตอบใหม่
--   weight_loss_6m    น้ำหนักตัวลดลงโดยไม่ตั้งใจในช่วง 6 เดือนที่ผ่านมา
--   intake_less_7d    ได้รับอาหารน้อยกว่าที่เคยได้ (> 7 วัน)
--   critical_illness  มีภาวะวิกฤตหรือกึ่งวิกฤตร่วมด้วย
--   weight_method     วิธีประเมินน้ำหนัก: weighed = ชั่ง · asked = ซักถาม · estimated = กะประมาณ
-- ยังไม่รันไฟล์นี้ = หน้าลงทะเบียนบันทึกได้ตามเดิม ไม่บังคับตอบ

BEGIN;

CREATE TABLE IF NOT EXISTS admission_nutrition_screen (
    an                      varchar(20) PRIMARY KEY,
    weight_loss_6m          boolean NOT NULL,
    intake_less_7d          boolean NOT NULL,
    critical_illness        boolean NOT NULL,
    weight_method           varchar(10) NOT NULL,
    first_admission_list_id integer,
    first_ward              varchar(20),
    created_by              varchar(100),
    created_at              timestamptz NOT NULL DEFAULT now(),
    updated_by              varchar(100),
    updated_at              timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_nutrition_screen_method CHECK (weight_method IN ('weighed', 'asked', 'estimated'))
);

COMMENT ON TABLE admission_nutrition_screen IS 'คัดกรองภาวะโภชนาการตอนรับเข้า 1 แถวต่อ AN (ตอบครั้งแรกที่รับเป็นผู้ป่วยใน รับย้ายใช้คำตอบเดิม)';
COMMENT ON COLUMN admission_nutrition_screen.weight_method IS 'วิธีประเมินน้ำหนัก: weighed ชั่ง · asked ซักถาม · estimated กะประมาณ';

COMMIT;
