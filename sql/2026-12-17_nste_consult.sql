-- NSTE-CARE: แบบบันทึกข้อมูลการให้คำปรึกษา-ผลการทำหัตถการผู้ป่วยกลุ่มโรคหัวใจและหลอดเลือด
-- ฐานข้อมูล: nurse   (ต้องรัน sql/2026-12-10_nste_care.sql ก่อน)
-- รันซ้ำได้ทั้งไฟล์ · ไม่มีข้อมูลตัวอย่าง
--
-- 1 เคส = 1 ฉบับ · ข้อมูลของแบบฟอร์มอยู่ใน data (jsonb ตรวจที่เซิร์ฟเวอร์: src/utils/nsteConsult.ts)
-- ประวัติการแก้ไขเก็บใน nste_step_logs (step_code = 'CONS')

BEGIN;

CREATE TABLE IF NOT EXISTS nste_consult_forms (
    case_id          integer      PRIMARY KEY REFERENCES nste_cases (case_id) ON DELETE CASCADE,
    data             jsonb        NOT NULL DEFAULT '{}'::jsonb,
    version          integer      NOT NULL DEFAULT 1,
    created_by       varchar(100),
    created_by_name  text,
    created_at       timestamptz  NOT NULL DEFAULT now(),
    updated_by       varchar(100),
    updated_by_name  text,
    updated_at       timestamptz  NOT NULL DEFAULT now()
);

COMMIT;
