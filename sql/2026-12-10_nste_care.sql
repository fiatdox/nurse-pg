-- NSTE-CARE: ติดตามผู้ป่วยเจ็บหน้าอก/NSTE-ACS ตาม Flow F1–F12 (หมวด "งานเฉพาะกิจ")
-- ฐานข้อมูล: nurse   (HIS อ่านอย่างเดียว ไม่แตะ)
-- รันซ้ำได้ทั้งไฟล์ · ไม่มีข้อมูลตัวอย่าง
--
-- หลังรัน:
--   1) ผู้ดูแลระบบเพิ่ม Case Manager ที่หน้า งานเฉพาะกิจ → ตั้งค่า Case Manager (NSTE-CARE)
--   2) พยาบาล ER/OPD เปิดเคสจากรายชื่อที่ระบบเสนอ (สั่ง hs Troponin I / รหัส R07.4 I20.0 I21.4)

BEGIN;

-- ผู้รับผิดชอบงานเฉพาะกิจ (ใช้ร่วมทุกระบบในหมวดนี้ · task_key เช่น 'nste_cm')
-- ผูกด้วย username ของ core_kon · ชื่อ/ตำแหน่งเก็บสำเนาไว้แสดงผล อ่านใหม่ตอนเพิ่ม
CREATE TABLE IF NOT EXISTS special_task_members (
    member_id        serial PRIMARY KEY,
    task_key         varchar(40)  NOT NULL,
    username         varchar(100) NOT NULL,
    fullname         text,
    position_name    text,
    major_name       text,
    is_active        boolean      NOT NULL DEFAULT true,
    added_by         varchar(100),
    added_by_name    text,
    added_at         timestamptz  NOT NULL DEFAULT now(),
    removed_by       varchar(100),
    removed_by_name  text,
    removed_at       timestamptz,
    CONSTRAINT special_task_members_uq UNIQUE (task_key, username),
    CONSTRAINT special_task_members_key_chk CHECK (task_key ~ '^[a-z][a-z0-9_]{1,39}$')
);

-- เคส: 1 visit (VN) = 1 เคส
CREATE TABLE IF NOT EXISTS nste_cases (
    case_id          serial PRIMARY KEY,
    hn               varchar(20)  NOT NULL,
    vn               varchar(20)  NOT NULL,
    an               varchar(20),
    visit_date       date         NOT NULL,
    arrive_at        timestamp,                       -- เวลามาถึง (ER: enter_er_time · OPD: เวลาเปิด visit)
    entry_point      varchar(10)  NOT NULL,
    initial_icd10    varchar(10),
    trigger_source   varchar(20)  NOT NULL DEFAULT 'manual',
    status           varchar(12)  NOT NULL DEFAULT 'open',
    opened_by        varchar(100),
    opened_by_name   text,
    opened_at        timestamptz  NOT NULL DEFAULT now(),   -- เวลาแจ้งเตือน (Alert)
    ack_by           varchar(100),
    ack_by_name      text,
    ack_at           timestamptz,                           -- Case Manager กดรับเคส
    closed_by        varchar(100),
    closed_by_name   text,
    closed_at        timestamptz,
    close_note       text,
    CONSTRAINT nste_cases_vn_uq UNIQUE (vn),
    CONSTRAINT nste_cases_entry_chk CHECK (entry_point IN ('ER', 'OPD', 'IPD')),
    CONSTRAINT nste_cases_trigger_chk CHECK (trigger_source IN ('troponin', 'icd', 'manual')),
    CONSTRAINT nste_cases_status_chk CHECK (status IN ('open', 'closed', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS nste_cases_visit_idx ON nste_cases (visit_date);
CREATE INDEX IF NOT EXISTS nste_cases_hn_idx ON nste_cases (hn);

-- ขั้นตอน F1–F12: 5 องค์ประกอบ (เวลา สถานะ ผู้รับผิดชอบ ตัวเลือก รหัสล่าช้า) + ข้อมูลของแบบบันทึก (jsonb ตรวจที่เซิร์ฟเวอร์)
CREATE TABLE IF NOT EXISTS nste_steps (
    case_id          integer      NOT NULL REFERENCES nste_cases (case_id) ON DELETE CASCADE,
    step_code        varchar(4)   NOT NULL,
    status           varchar(12)  NOT NULL DEFAULT 'pending',
    started_at       timestamp,
    finished_at      timestamp,
    responsible      varchar(100),
    responsible_name text,
    delay_code       varchar(4),
    delay_note       text,
    data             jsonb        NOT NULL DEFAULT '{}'::jsonb,
    version          integer      NOT NULL DEFAULT 1,
    updated_by       varchar(100),
    updated_by_name  text,
    updated_at       timestamptz  NOT NULL DEFAULT now(),
    PRIMARY KEY (case_id, step_code),
    CONSTRAINT nste_steps_code_chk CHECK (step_code ~ '^F([1-9]|1[0-2])$'),
    CONSTRAINT nste_steps_status_chk CHECK (status IN ('pending', 'in_progress', 'done', 'cancelled')),
    CONSTRAINT nste_steps_delay_chk CHECK (delay_code IS NULL OR delay_code IN ('D01','D02','D03','D04','D05','D06','D07','D08','D99'))
);
CREATE INDEX IF NOT EXISTS nste_steps_delay_idx ON nste_steps (delay_code) WHERE delay_code IS NOT NULL;

-- ประวัติการแก้ไข (สำเนาก่อนแก้ทุกครั้ง)
CREATE TABLE IF NOT EXISTS nste_step_logs (
    log_id           bigserial PRIMARY KEY,
    case_id          integer      NOT NULL REFERENCES nste_cases (case_id) ON DELETE CASCADE,
    step_code        varchar(4)   NOT NULL,
    action           varchar(20)  NOT NULL,
    snapshot         jsonb,
    changed_by       varchar(100),
    changed_by_name  text,
    changed_at       timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nste_step_logs_case_idx ON nste_step_logs (case_id, changed_at);

COMMIT;
