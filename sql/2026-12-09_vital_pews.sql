-- PEWS (Pediatric Early Warning Score) และ CRT ในบันทึกสัญญาณชีพ สำหรับฟอร์มปรอทเด็ก
-- ฐานข้อมูล: nurse

/*
  ผู้ป่วยอายุต่ำกว่า 16 ปีไม่ใช้ NEWS2 ใช้ PEWS ตามฟอร์มปรอทเด็กของโรงพยาบาล 4 ช่วงอายุ
  (1 เดือน–1 ปี · 1–4 ปี · 5–12 ปี · มากกว่า 12–15 ปี) เกณฑ์ RR/HR ต่างกันตามช่วงอายุ

  crt_sec        Capillary refill time (วินาที) วัดได้ทุกวัย
  pews_resp      PEWS ด้านการหายใจ 0–3     ┐
  pews_cvs       PEWS ด้านหัวใจ/ไหลเวียน 0–3 ├ พยาบาลเลือกเอง (หน้าจอเสนอขั้นต่ำจาก RR/HR/CRT/O2 ให้)
  pews_behavior  PEWS ด้านพฤติกรรม 0–3       ┘
  pews_score     ผลรวม 0–9 server คำนวณเมื่อกรอกครบทั้ง 3 ด้าน
  pews_band      ช่วงอายุที่ใช้ให้คะแนน (เกณฑ์ตอนบันทึก ผู้ป่วยโตข้ามช่วงแล้วคะแนนเดิมไม่เปลี่ยนความหมาย)

  อัตราการหายใจ: เดิมจำกัด 5–60 ครั้ง/นาที แต่ทารกหายใจเกิน 60 ได้ และ RR > 60 คือเกณฑ์ PEWS 2 คะแนนของทารก
  จึงขยายเป็น 5–120

  แถวเดิมทุกแถวเป็น NULL ไม่มีอะไรเปลี่ยน · ทั้งไฟล์อยู่ใน transaction · รันซ้ำได้
*/

BEGIN;

ALTER TABLE nursing_vital_records
    ADD COLUMN IF NOT EXISTS crt_sec       numeric(3,1),
    ADD COLUMN IF NOT EXISTS pews_resp     smallint,
    ADD COLUMN IF NOT EXISTS pews_cvs      smallint,
    ADD COLUMN IF NOT EXISTS pews_behavior smallint,
    ADD COLUMN IF NOT EXISTS pews_score    smallint,
    ADD COLUMN IF NOT EXISTS pews_band     varchar(10);

ALTER TABLE nursing_vital_records
    DROP CONSTRAINT IF EXISTS chk_vital_crt,
    DROP CONSTRAINT IF EXISTS chk_vital_pews_resp,
    DROP CONSTRAINT IF EXISTS chk_vital_pews_cvs,
    DROP CONSTRAINT IF EXISTS chk_vital_pews_behavior,
    DROP CONSTRAINT IF EXISTS chk_vital_pews_score,
    DROP CONSTRAINT IF EXISTS chk_vital_pews_band;

ALTER TABLE nursing_vital_records
    ADD CONSTRAINT chk_vital_crt           CHECK (crt_sec IS NULL OR (crt_sec >= 0 AND crt_sec <= 10)),
    ADD CONSTRAINT chk_vital_pews_resp     CHECK (pews_resp IS NULL OR pews_resp BETWEEN 0 AND 3),
    ADD CONSTRAINT chk_vital_pews_cvs      CHECK (pews_cvs IS NULL OR pews_cvs BETWEEN 0 AND 3),
    ADD CONSTRAINT chk_vital_pews_behavior CHECK (pews_behavior IS NULL OR pews_behavior BETWEEN 0 AND 3),
    ADD CONSTRAINT chk_vital_pews_score    CHECK (pews_score IS NULL OR pews_score BETWEEN 0 AND 9),
    ADD CONSTRAINT chk_vital_pews_band     CHECK (pews_band IS NULL OR pews_band IN ('infant', 'toddler', 'school', 'teen'));

-- อัตราการหายใจ 5–60 → 5–120 (ทารก)
ALTER TABLE nursing_vital_records DROP CONSTRAINT IF EXISTS chk_vital_r;
ALTER TABLE nursing_vital_records
    ADD CONSTRAINT chk_vital_r CHECK (vital_r IS NULL OR (vital_r >= 5 AND vital_r <= 120));

COMMENT ON COLUMN nursing_vital_records.crt_sec IS 'Capillary refill time (วินาที)';
COMMENT ON COLUMN nursing_vital_records.pews_resp IS 'PEWS ด้านการหายใจ 0-3 (ผู้ป่วยอายุ < 16 ปี)';
COMMENT ON COLUMN nursing_vital_records.pews_cvs IS 'PEWS ด้านหัวใจและการไหลเวียน 0-3';
COMMENT ON COLUMN nursing_vital_records.pews_behavior IS 'PEWS ด้านพฤติกรรม 0-3';
COMMENT ON COLUMN nursing_vital_records.pews_score IS 'PEWS รวม 0-9 (server คำนวณเมื่อกรอกครบ 3 ด้าน)';
COMMENT ON COLUMN nursing_vital_records.pews_band IS 'ช่วงอายุตามฟอร์มปรอทเด็ก: infant 1ด.-1ปี · toddler 1-4 · school 5-12 · teen >12-15';

COMMIT;
