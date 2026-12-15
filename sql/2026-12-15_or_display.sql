-- จอทีวีหน้าห้องผ่าตัด: รหัสจอแยกจากบัญชีเจ้าหน้าที่ อ่านได้อย่างเดียว ไม่หมดอายุ ยกเลิกได้
-- เก็บแค่ค่าแฮช (SHA-256) ของรหัส ตัวรหัสจริงแสดงครั้งเดียวตอนสร้าง
BEGIN;

CREATE TABLE IF NOT EXISTS or_displays (
    id            SERIAL PRIMARY KEY,
    name          VARCHAR(100) NOT NULL,
    key_hash      CHAR(64)     NOT NULL UNIQUE,
    -- masked = ชื่อย่อผู้ป่วย (ส*** ก***) · none = ไม่แสดงผู้ป่วย  (ไม่มีแบบเต็ม เพราะเป็นจอสาธารณะ)
    show_patient  VARCHAR(10)  NOT NULL DEFAULT 'masked' CHECK (show_patient IN ('masked', 'none')),
    is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
    last_seen_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
    created_by    VARCHAR(50),
    revoked_at    TIMESTAMPTZ,
    revoked_by    VARCHAR(50)
);

COMMIT;
