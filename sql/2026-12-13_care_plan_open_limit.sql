-- แม่แบบแผนการพยาบาล: ตั้งได้ว่าผู้ป่วยหนึ่งราย (AN) เปิดใบจากแม่แบบนี้ได้กี่ใบ
--   none          = ไม่จำกัด (ค่าเดิมของทุกแม่แบบ)
--   one_open      = ทีละใบ — ต้องปิดใบร่างเดิมเข้าเวชระเบียนก่อนจึงเปิดใบใหม่ได้
--   one_per_admit = ใบเดียวตลอดการนอนโรงพยาบาลครั้งนี้ (ไม่นับใบที่ยกเลิก)
-- ฝั่ง server อ่านคอลัมน์นี้ผ่าน to_jsonb จึงยังทำงานได้ก่อนรันไฟล์นี้ (ถือเป็น none)
ALTER TABLE care_plan_templates
    ADD COLUMN IF NOT EXISTS open_limit varchar(16) NOT NULL DEFAULT 'none';

ALTER TABLE care_plan_templates
    DROP CONSTRAINT IF EXISTS ck_cpt_open_limit;
ALTER TABLE care_plan_templates
    ADD CONSTRAINT ck_cpt_open_limit CHECK (open_limit IN ('none', 'one_open', 'one_per_admit'));
