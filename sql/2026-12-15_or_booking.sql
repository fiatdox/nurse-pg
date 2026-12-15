-- ระบบจองห้องผ่าตัด (OR booking) — ฐาน nurse
--
-- ตารางตั้งค่า: อุปกรณ์ · ห้อง · ประเภทเคส · บุคลากร OR (+วันลา) · ทีม
-- ตารางงาน: การจอง (ยกเลิก = ตั้ง is_cancelled ไม่ลบแถว เพื่อตามรอยได้)
--
-- เวลาเก็บเป็น "นาทีนับจากเที่ยงคืน" (เช่น 08:30 = 510) ตามตารางจองที่แบ่งช่องละ 30 นาที
-- ไม่มีข้อมูลตัวอย่าง: ห้อง/อุปกรณ์/บุคลากรจริงตั้งเองที่หน้า "จัดการห้อง/อุปกรณ์" และ "บุคลากร/ทีม"
-- รันซ้ำได้ (IF NOT EXISTS)

BEGIN;

CREATE TABLE IF NOT EXISTS or_equipment (
    id          SERIAL PRIMARY KEY,
    name        VARCHAR(200) NOT NULL,
    -- ใช้ร่วม = เครื่องเคลื่อนย้ายเข้าห้องไหนก็ได้ แต่มีจำนวนจำกัด (qty) และต้องพัก/ฆ่าเชื้อระหว่างเคส (turn_min)
    -- ไม่ใช้ร่วม = ติดตั้งประจำห้อง (ดู or_rooms.equipment_ids)
    shared      BOOLEAN NOT NULL DEFAULT FALSE,
    qty         INTEGER NOT NULL DEFAULT 1 CHECK (qty >= 0),
    turn_min    INTEGER NOT NULL DEFAULT 0 CHECK (turn_min >= 0),
    is_active   BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMP NOT NULL DEFAULT now(),
    created_by  VARCHAR(100),
    updated_at  TIMESTAMP NOT NULL DEFAULT now(),
    updated_by  VARCHAR(100)
);

CREATE TABLE IF NOT EXISTS or_rooms (
    id            SERIAL PRIMARY KEY,
    name          VARCHAR(100) NOT NULL,
    floor         VARCHAR(50),
    -- active = เปิดให้จอง · maint = ปิดปรับปรุง (แสดงบนตารางแต่จองไม่ได้)
    status        VARCHAR(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'maint')),
    note          VARCHAR(300),
    equipment_ids INTEGER[] NOT NULL DEFAULT '{}',
    sort_order    INTEGER NOT NULL DEFAULT 0,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMP NOT NULL DEFAULT now(),
    created_by    VARCHAR(100),
    updated_at    TIMESTAMP NOT NULL DEFAULT now(),
    updated_by    VARCHAR(100)
);

CREATE TABLE IF NOT EXISTS or_case_types (
    id                     SERIAL PRIMARY KEY,
    name                   VARCHAR(200) NOT NULL,
    color                  VARCHAR(9) NOT NULL DEFAULT '#2f6fd6',
    -- ga | reg | mac | none (ค่าเริ่มต้นของการระงับความรู้สึก เปลี่ยนได้ตอนจอง)
    anes_default           VARCHAR(5) NOT NULL DEFAULT 'ga' CHECK (anes_default IN ('ga', 'reg', 'mac', 'none')),
    required_equipment_ids INTEGER[] NOT NULL DEFAULT '{}',
    -- จำนวนคนต่อตำแหน่ง เช่น {"surg":1,"anes":1,"scrub":2,"circ":1,"anrn":1,"aide":1}
    staff_req              JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_active              BOOLEAN NOT NULL DEFAULT TRUE,
    created_at             TIMESTAMP NOT NULL DEFAULT now(),
    created_by             VARCHAR(100),
    updated_at             TIMESTAMP NOT NULL DEFAULT now(),
    updated_by             VARCHAR(100)
);

CREATE TABLE IF NOT EXISTS or_staff (
    id          SERIAL PRIMARY KEY,
    name        VARCHAR(200) NOT NULL,
    -- surg ศัลยแพทย์ · anes วิสัญญีแพทย์ · scrub · circ · anrn วิสัญญีพยาบาล · aide ผู้ช่วย/เปล
    role        VARCHAR(10) NOT NULL CHECK (role IN ('surg', 'anes', 'scrub', 'circ', 'anrn', 'aide')),
    -- ชั้นที่ประจำ (ว่าง = ทุกชั้น) ใช้เลือกคนชั้นเดียวกับห้องก่อน
    floor       VARCHAR(50),
    shift_start INTEGER NOT NULL DEFAULT 480 CHECK (shift_start BETWEEN 0 AND 1440),
    shift_end   INTEGER NOT NULL DEFAULT 960 CHECK (shift_end BETWEEN 0 AND 1440),
    -- ผูกบัญชีผู้ใช้ (ไม่บังคับ)
    username    VARCHAR(100),
    is_active   BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMP NOT NULL DEFAULT now(),
    created_by  VARCHAR(100),
    updated_at  TIMESTAMP NOT NULL DEFAULT now(),
    updated_by  VARCHAR(100),
    CHECK (shift_end > shift_start)
);

CREATE TABLE IF NOT EXISTS or_staff_leave (
    staff_id   INTEGER NOT NULL REFERENCES or_staff(id),
    leave_date DATE NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    created_by VARCHAR(100),
    PRIMARY KEY (staff_id, leave_date)
);

CREATE TABLE IF NOT EXISTS or_teams (
    id         SERIAL PRIMARY KEY,
    name       VARCHAR(200) NOT NULL,
    note       VARCHAR(300),
    member_ids INTEGER[] NOT NULL DEFAULT '{}',
    is_active  BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    created_by VARCHAR(100),
    updated_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_by VARCHAR(100)
);

CREATE TABLE IF NOT EXISTS or_bookings (
    id            BIGSERIAL PRIMARY KEY,
    room_id       INTEGER NOT NULL REFERENCES or_rooms(id),
    op_date       DATE NOT NULL,
    start_min     INTEGER NOT NULL CHECK (start_min BETWEEN 0 AND 1440),
    end_min       INTEGER NOT NULL CHECK (end_min BETWEEN 0 AND 1440),
    case_type_id  INTEGER NOT NULL REFERENCES or_case_types(id),
    hn            VARCHAR(20),
    -- ชื่อตอนจอง (จาก HIS) เก็บไว้ให้ตารางไม่ต้องถาม HIS ทุกครั้ง
    patient_name  VARCHAR(200),
    note          VARCHAR(500),
    anes_type     VARCHAR(5) NOT NULL DEFAULT 'ga' CHECK (anes_type IN ('ga', 'reg', 'mac', 'none')),
    asa           VARCHAR(2),
    preop_done    BOOLEAN NOT NULL DEFAULT FALSE,
    anes_note     VARCHAR(500),
    team_id       INTEGER REFERENCES or_teams(id),
    staff_ids     INTEGER[] NOT NULL DEFAULT '{}',
    is_cancelled  BOOLEAN NOT NULL DEFAULT FALSE,
    cancel_reason VARCHAR(300),
    cancelled_at  TIMESTAMP,
    cancelled_by  VARCHAR(100),
    created_at    TIMESTAMP NOT NULL DEFAULT now(),
    created_by    VARCHAR(100),
    updated_at    TIMESTAMP NOT NULL DEFAULT now(),
    updated_by    VARCHAR(100),
    CHECK (end_min > start_min)
);

CREATE INDEX IF NOT EXISTS or_bookings_date_idx ON or_bookings (op_date) WHERE NOT is_cancelled;
CREATE INDEX IF NOT EXISTS or_bookings_room_date_idx ON or_bookings (room_id, op_date) WHERE NOT is_cancelled;

COMMIT;
