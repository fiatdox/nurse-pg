-- ก้าวสู่ paperless: แบบบันทึกที่เหลือ + การลงนาม/ล็อก/ประวัติการแก้ + audit log
-- ฐานข้อมูล: nurse  ·  รันซ้ำได้ (IF NOT EXISTS ทุกคำสั่ง)
--
-- 1) nursing_assessments (Braden / Fall risk / GCS / Mental health) — เพิ่มคอลัมน์ลงนาม
-- 2) nursing_record_forms — แบบบันทึกที่ไม่ใช่การให้คะแนน 6 ชนิด เก็บรายละเอียดใน data (jsonb)
--      handover · education · restraint · special_care · wound_care · discharge
-- 3) nursing_record_revisions — สำเนาฉบับก่อนแก้/ก่อนลบ ทุกครั้ง (ไม่มีการลบแถวในตารางนี้)
-- 4) nursing_audit_log — ใครเปิดดู/บันทึก/แก้/ลบ/พิมพ์ เวชระเบียนของ AN ไหน เมื่อไร
--
-- การลงนาม: ผู้บันทึกมาจากบัญชีที่เข้าสู่ระบบ (ไม่รับชื่อจาก client)
--   content_hash = sha256 ของเนื้อหาที่ลงนาม ใช้ตรวจว่าแถวถูกแก้ตรงในฐานข้อมูลโดยไม่ผ่านระบบหรือไม่
--   หลังล็อก (ผู้อื่น หรือพ้น 24 ชม.) แก้/ลบได้เมื่อระบุเหตุผล และเก็บฉบับเดิมไว้ใน nursing_record_revisions

-- ---------------------------------------------------------------------------
-- 1) nursing_assessments
-- ---------------------------------------------------------------------------
ALTER TABLE nursing_assessments ADD COLUMN IF NOT EXISTS signed_by       varchar(100);
ALTER TABLE nursing_assessments ADD COLUMN IF NOT EXISTS signed_name     varchar(200);
ALTER TABLE nursing_assessments ADD COLUMN IF NOT EXISTS signed_position varchar(200);
ALTER TABLE nursing_assessments ADD COLUMN IF NOT EXISTS signed_at       timestamp;
ALTER TABLE nursing_assessments ADD COLUMN IF NOT EXISTS content_hash    varchar(64);
ALTER TABLE nursing_assessments ADD COLUMN IF NOT EXISTS version         integer NOT NULL DEFAULT 1;

-- ---------------------------------------------------------------------------
-- 2) nursing_record_forms
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nursing_record_forms (
    id               bigserial PRIMARY KEY,
    an               varchar(20)  NOT NULL,
    ward_code        varchar(20),
    ward_name        varchar(200),
    form_type        varchar(20)  NOT NULL CHECK (form_type IN
                       ('handover', 'education', 'restraint', 'special_care', 'wound_care', 'discharge')),
    record_datetime  timestamp    NOT NULL,
    shift            varchar(10),
    data             jsonb        NOT NULL DEFAULT '{}'::jsonb,
    staff_id         varchar(50),
    nurse_name       varchar(200),
    signed_by        varchar(100),
    signed_name      varchar(200),
    signed_position  varchar(200),
    signed_at        timestamp,
    content_hash     varchar(64),
    version          integer   NOT NULL DEFAULT 1,
    created_at       timestamp NOT NULL DEFAULT now(),
    created_by       varchar(100),
    updated_at       timestamp NOT NULL DEFAULT now(),
    updated_by       varchar(100),
    is_deleted       boolean   NOT NULL DEFAULT false
);
COMMENT ON TABLE nursing_record_forms IS 'แบบบันทึกทางการพยาบาลที่ไม่ใช่การให้คะแนน (ส่งเวร สอนผู้ป่วย ผูกยึด ดูแลพิเศษ ทำแผล จำหน่าย) รายละเอียดใน data';

CREATE INDEX IF NOT EXISTS idx_nursing_record_forms_an
    ON nursing_record_forms (an, form_type, record_datetime DESC) WHERE NOT is_deleted;

-- บันทึกการจำหน่าย: หนึ่ง AN หนึ่งใบ
CREATE UNIQUE INDEX IF NOT EXISTS uq_nursing_record_forms_discharge
    ON nursing_record_forms (an) WHERE form_type = 'discharge' AND NOT is_deleted;

-- ---------------------------------------------------------------------------
-- 3) nursing_record_revisions
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nursing_record_revisions (
    id            bigserial PRIMARY KEY,
    source_table  varchar(60)  NOT NULL,
    record_id     bigint       NOT NULL,
    an            varchar(20),
    version       integer      NOT NULL,
    action        varchar(10)  NOT NULL CHECK (action IN ('update', 'delete')),
    snapshot      jsonb        NOT NULL,
    content_hash  varchar(64),
    reason        text,
    changed_by    varchar(100),
    changed_name  varchar(200),
    changed_at    timestamp    NOT NULL DEFAULT now()
);
COMMENT ON TABLE nursing_record_revisions IS 'ฉบับก่อนแก้/ก่อนลบของแบบบันทึก (ประวัติการแก้ไขเวชระเบียน)';

CREATE INDEX IF NOT EXISTS idx_nursing_record_revisions_rec
    ON nursing_record_revisions (source_table, record_id, version);

-- ---------------------------------------------------------------------------
-- 4) nursing_audit_log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nursing_audit_log (
    id          bigserial PRIMARY KEY,
    at          timestamp    NOT NULL DEFAULT now(),
    username    varchar(100),
    action      varchar(10)  NOT NULL,      -- view / create / update / delete / export
    method      varchar(10),
    path        varchar(300),
    an          varchar(20),
    record_id   bigint,
    status      smallint,
    ip          varchar(60)
);
COMMENT ON TABLE nursing_audit_log IS 'การเข้าถึงเวชระเบียนทางการพยาบาล (ไม่เก็บเนื้อหาที่บันทึก เก็บเฉพาะใคร ทำอะไร กับ AN ไหน เมื่อไร)';

CREATE INDEX IF NOT EXISTS idx_nursing_audit_log_an   ON nursing_audit_log (an, at DESC);
CREATE INDEX IF NOT EXISTS idx_nursing_audit_log_user ON nursing_audit_log (username, at DESC);
