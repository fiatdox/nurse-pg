-- รูปพื้นหลังของรายการประเมินชนิด "รูปวาด" ในแม่แบบแผนการพยาบาล (เช่น แผนภาพดวงตา)
-- เก็บในฐานข้อมูล (bytea) ไม่ใช่ดิสก์ — รูปเป็นแผนภาพอ้างอิงขนาดเล็ก สำรองไปพร้อมฐานข้อมูล
-- แถวไม่ถูกแก้หรือลบ: ใบบันทึกที่เปิดไปแล้วอ้างถึงรูปเดิมด้วย id ได้ตลอด แม้แม่แบบเปลี่ยนรูปภายหลัง
-- sha256 กันอัปโหลดรูปเดียวกันซ้ำ (ได้ id เดิมกลับไป)
CREATE TABLE IF NOT EXISTS care_plan_images (
    id            bigserial    PRIMARY KEY,
    mime_type     varchar(20)  NOT NULL,
    byte_size     integer      NOT NULL,
    sha256        char(64)     NOT NULL,
    data          bytea        NOT NULL,
    original_name varchar(255),
    created_at    timestamp    NOT NULL DEFAULT now(),
    created_by    varchar(50)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cpi_sha256 ON care_plan_images (sha256);
