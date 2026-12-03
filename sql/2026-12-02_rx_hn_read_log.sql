-- สถิติการอ่าน HN จากภาพใบสั่งยา (POST /api/v1/rx/read-hn)
-- ฐานข้อมูล: nurse
--
-- ใช้ตอบคำถาม "บางเครื่องอ่านได้ บางเครื่องอ่านไม่ติด เป็นเพราะ server ทำงานหนักช่วงนั้นหรือเพราะเครื่อง client"
-- หนึ่งแถว = หนึ่งครั้งที่แนบไฟล์แล้วระบบพยายามอ่าน HN
--
-- ไม่เก็บภาพ ไม่เก็บเลข HN ไม่เก็บชื่อผู้ป่วย — เก็บแค่จำนวน เวลา และภาระเครื่อง
-- เก็บชื่อผู้ใช้ / IP / เครื่อง เพื่อแยกว่าปัญหาเกิดกับเครื่องไหน

CREATE TABLE IF NOT EXISTS rx_hn_read_log (
    id                bigserial PRIMARY KEY,
    at                timestamptz  NOT NULL DEFAULT now(),
    username          varchar(100),
    ward              integer,
    ip                varchar(64),
    user_agent        varchar(255),
    device_id         varchar(64),               -- รหัสสุ่มต่อเบราว์เซอร์ (localStorage) แยกเครื่องได้แม้ IP เปลี่ยน

    -- ฝั่งเครื่อง client
    client_prep_ms    integer,                   -- เวลาแปลง PDF/ภาพ + อ่านบาร์โค้ดในเบราว์เซอร์
    client_cores      smallint,                  -- navigator.hardwareConcurrency
    client_mem_gb     numeric(4,1),              -- navigator.deviceMemory (Chrome/Edge เท่านั้น, สูงสุด 8)
    client_source     varchar(10),               -- pdf_text / barcode / ว่าง = ต้องพึ่ง OCR
    client_stage      varchar(10),               -- แถวที่เครื่อง client รายงานเอง: prepare (เตรียมภาพพัง) / request (ส่งไม่ถึงหรือ server ตอบผิดพลาด)
    client_error      varchar(200),

    -- ฝั่ง server
    engine            varchar(10),               -- tesseract / paddle (ตัวที่อ่านจริง)
    region            varchar(4),                -- roi / full
    queue_depth       smallint,                  -- งาน OCR ที่รอคิวอยู่ก่อนตอนคำขอนี้มาถึง
    queue_wait_ms     integer,                   -- เวลาที่รอคิว OCR (รวมทุกรอบของคำขอนี้)
    roi_ms            integer,                   -- เวลาอ่านแถบ HN
    full_ms           integer,                   -- เวลาอ่านทั้งหน้า
    total_ms          integer,                   -- เวลาทั้งคำขอที่ server
    cpu_before        smallint,                  -- CPU ทั้งเครื่อง (%) ช่วง ~5 วินาทีก่อนคำขอมาถึง
    cpu_during        smallint,                  -- CPU ทั้งเครื่อง (%) ระหว่างคำขอ (รวมการ OCR ของคำขอนี้เอง)
    proc_cpu_during   smallint,                  -- CPU ที่ backend ตัวนี้ใช้ (% ของทั้งเครื่อง) ระหว่างคำขอ
    mem_free_mb       integer,
    rss_mb            integer,
    timed_out         boolean      NOT NULL DEFAULT false,
    ocr_failed        boolean      NOT NULL DEFAULT false,
    ocr_unavailable   boolean      NOT NULL DEFAULT false,
    his_down          boolean      NOT NULL DEFAULT false,
    candidates        smallint,                  -- จำนวนเลขที่อ่านได้
    in_ward           smallint,                  -- จำนวนเลขที่เป็นผู้ป่วยหอนี้
    outcome           varchar(16)  NOT NULL      -- auto / multi / other_ward / no_match / no_digits / ocr_failed / timeout / unavailable / his_down / client_error
);

CREATE INDEX IF NOT EXISTS rx_hn_read_log_at_idx ON rx_hn_read_log (at);
CREATE INDEX IF NOT EXISTS rx_hn_read_log_device_idx ON rx_hn_read_log (device_id, at);

COMMENT ON TABLE rx_hn_read_log IS 'สถิติการอ่าน HN จากภาพใบสั่งยา — ภาระ server/client ต่อครั้ง ไม่มีภาพ ไม่มีเลข HN';
