-- ทรัพยากรที่ backend (nurse-pg) ใช้ รายนาที — หน้า "Monitor backend" ของแอดมิน
-- ฐานข้อมูล: nurse
--
-- backend เก็บค่าทุก 5 วินาทีในหน่วยความจำ (ดูสด 1 ชม.ล่าสุด) แล้วรวมเป็นแถวละ 1 นาทีลงตารางนี้
-- ใช้ดูย้อนหลังว่าแต่ละช่วงเวลา CPU / RAM / จำนวนคำขอ / OCR เป็นอย่างไร
-- ประมาณ 1,440 แถวต่อวัน (~0.5 ล้านแถวต่อปี) ยังไม่มีการลบอัตโนมัติ
--
-- ไม่มีข้อมูลผู้ป่วยหรือผู้ใช้

CREATE TABLE IF NOT EXISTS server_metrics (
    host            varchar(64)  NOT NULL,       -- ชื่อเครื่อง (เผื่อรันหลายเครื่อง)
    at              timestamptz  NOT NULL,       -- ต้นนาที
    samples         smallint     NOT NULL,       -- จำนวนรอบวัดในนาทีนี้ (ปกติ 12 · น้อยกว่าแปลว่าเพิ่งเปิดหรือเครื่องค้าง)
    cpu_avg         smallint,                    -- CPU ทั้งเครื่อง (%)
    cpu_max         smallint,
    proc_avg        smallint,                    -- CPU ที่ backend ตัวนี้ใช้ (% ของทั้งเครื่อง)
    proc_max        smallint,
    rss_mb          integer,                     -- RAM ที่ backend ใช้ (สูงสุดในนาที)
    heap_mb         integer,                     -- JS heap ที่ใช้อยู่ (สูงสุดในนาที)
    mem_free_mb     integer,                     -- RAM ว่างของเครื่อง (ต่ำสุดในนาที)
    loop_lag_ms     integer,                     -- event loop ค้างนานสุด (ms) — สูง = backend ตอบช้าทุกคำขอ
    req_count       integer      NOT NULL DEFAULT 0,
    req_4xx         integer      NOT NULL DEFAULT 0,
    req_5xx         integer      NOT NULL DEFAULT 0,
    req_avg_ms      integer,
    req_p95_ms      integer,
    req_max_ms      integer,
    ocr_jobs        integer      NOT NULL DEFAULT 0, -- งาน OCR ที่อ่านจบในนาทีนี้
    ocr_busy_ms     integer      NOT NULL DEFAULT 0, -- เวลาที่ตัวอ่าน OCR ทำงาน (สูงสุด 60000 = ไม่ว่างทั้งนาที)
    ocr_queue_max   smallint     NOT NULL DEFAULT 0,
    PRIMARY KEY (host, at)
);

CREATE INDEX IF NOT EXISTS server_metrics_at_idx ON server_metrics (at);

COMMENT ON TABLE server_metrics IS 'ทรัพยากรที่ backend ใช้ รายนาที (CPU/RAM/คำขอ/OCR) — หน้า Monitor backend';
