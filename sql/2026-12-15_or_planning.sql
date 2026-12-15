-- ระบบจองห้องผ่าตัด ส่วนวางแผนล่วงหน้า (รันหลัง 2026-12-15_or_booking.sql) — ฐาน nurse
--
-- 1. เวลาเปิดห้องสำหรับเคสนัด (ใช้คิด % การใช้ห้อง และช่องที่ระบบแนะนำ) · ค่าเริ่มต้น 08:00–16:00
-- 2. เวลาเข้า-ออกห้องจริงของแต่ละการจอง (เทียบแผนกับจริง และใช้ประมาณเวลาเคสครั้งต่อไป)
-- 3. บล็อกห้องรายสัปดาห์ให้แผนก/แพทย์ — จองทับได้เฉพาะเจ้าของ จนถึง release_days วันก่อนวันผ่าตัด แล้วเปิดให้ทุกคน
--    ปล่อยก่อนกำหนดเป็นรายวันได้ (or_block_releases)
-- ไม่มีข้อมูลตัวอย่าง · รันซ้ำได้

BEGIN;

ALTER TABLE or_rooms ADD COLUMN IF NOT EXISTS open_min  INTEGER NOT NULL DEFAULT 480;
ALTER TABLE or_rooms ADD COLUMN IF NOT EXISTS close_min INTEGER NOT NULL DEFAULT 960;

ALTER TABLE or_bookings ADD COLUMN IF NOT EXISTS actual_in_min  INTEGER CHECK (actual_in_min BETWEEN 0 AND 1440);
ALTER TABLE or_bookings ADD COLUMN IF NOT EXISTS actual_out_min INTEGER CHECK (actual_out_min BETWEEN 0 AND 1440);
ALTER TABLE or_bookings ADD COLUMN IF NOT EXISTS actual_by      VARCHAR(100);
ALTER TABLE or_bookings ADD COLUMN IF NOT EXISTS actual_at      TIMESTAMP;

CREATE TABLE IF NOT EXISTS or_blocks (
    id             SERIAL PRIMARY KEY,
    room_id        INTEGER NOT NULL REFERENCES or_rooms(id),
    -- 0 = อาทิตย์ … 6 = เสาร์
    weekday        SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    start_min      INTEGER NOT NULL CHECK (start_min BETWEEN 0 AND 1440),
    end_min        INTEGER NOT NULL CHECK (end_min BETWEEN 0 AND 1440),
    -- ชื่อที่แสดง เช่น "ศัลยกรรมกระดูก" หรือ "นพ. … (เข่า/สะโพก)"
    owner_name     VARCHAR(200) NOT NULL,
    -- การจองที่นับเป็นของเจ้าของบล็อก: ประเภทเคสอยู่ในรายการ หรือมีศัลยแพทย์ในรายการอยู่ในทีม
    case_type_ids  INTEGER[] NOT NULL DEFAULT '{}',
    surgeon_ids    INTEGER[] NOT NULL DEFAULT '{}',
    -- ปล่อยให้ทุกคนจองได้เมื่อเหลือไม่เกินกี่วันก่อนวันผ่าตัด
    release_days   INTEGER NOT NULL DEFAULT 3 CHECK (release_days BETWEEN 0 AND 60),
    valid_from     DATE,
    valid_to       DATE,
    is_active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at     TIMESTAMP NOT NULL DEFAULT now(),
    created_by     VARCHAR(100),
    updated_at     TIMESTAMP NOT NULL DEFAULT now(),
    updated_by     VARCHAR(100),
    CHECK (end_min > start_min)
);

CREATE TABLE IF NOT EXISTS or_block_releases (
    block_id     INTEGER NOT NULL REFERENCES or_blocks(id),
    release_date DATE NOT NULL,
    created_at   TIMESTAMP NOT NULL DEFAULT now(),
    created_by   VARCHAR(100),
    PRIMARY KEY (block_id, release_date)
);

COMMIT;
