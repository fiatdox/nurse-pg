-- NSTE-CARE: บันทึกการแจ้งเตือนผล Troponin เข้ากลุ่ม LINE (MOPH Notify)
-- ฐานข้อมูล: nurse   (HIS อ่านอย่างเดียว ไม่แตะ) · รันซ้ำได้ · ไม่มีข้อมูลตัวอย่าง
--
-- ใช้กันส่งซ้ำ: restart หรือเปิดหลายเครื่องพร้อมกัน ผลหนึ่งค่าก็ส่งครั้งเดียว
-- ไม่เก็บชื่อ/HN — มี VN กับเลขใบ Lab พอให้ตามกลับไปดูใน HIS ได้

BEGIN;

CREATE TABLE IF NOT EXISTS nste_alerts (
    alert_id          bigserial PRIMARY KEY,
    vn                varchar(20)  NOT NULL,
    lab_order_number  varchar(30)  NOT NULL,
    lab_items_code    integer      NOT NULL,
    result_value      varchar(50)  NOT NULL,          -- อยู่ใน unique ด้วย: แล็บแก้ผลแล้วต้องพิจารณาใหม่
    value_num         numeric,
    flag              varchar(12)  NOT NULL,
    kind              varchar(12),                    -- first = พบครั้งแรก · level = ขึ้นเป็นสูงมาก · rise = เพิ่มจากที่แจ้งไว้
    status            varchar(12)  NOT NULL DEFAULT 'sending',
    attempts          integer      NOT NULL DEFAULT 1,
    reported_at       timestamp,                      -- เวลารายงานผลใน HIS
    created_at        timestamptz  NOT NULL DEFAULT now(),
    updated_at        timestamptz  NOT NULL DEFAULT now(),
    sent_at           timestamptz,
    last_error        text,
    CONSTRAINT nste_alerts_result_uq UNIQUE (lab_order_number, lab_items_code, result_value),
    CONSTRAINT nste_alerts_flag_chk CHECK (flag IN ('high', 'very_high')),
    CONSTRAINT nste_alerts_status_chk CHECK (status IN ('sending', 'sent', 'failed', 'skipped'))
);
CREATE INDEX IF NOT EXISTS nste_alerts_vn_idx ON nste_alerts (vn, created_at);

COMMIT;
