-- ค่าของว่างผู้บริจาคโลหิต: อยู่ในสัญญาจ้างทำอาหารฉบับเดียวกัน แต่คิดเป็น "ชุด" ไม่ใช่มื้อ/วัน
--
-- 1) food_types.billing_unit — 'meal' = คิดแบบสั่งอาหาร (ครบ 3 มื้อคิดราคาวัน) · 'set' = จำนวนชุด × ราคาต่อชุด
--    ราคาต่อชุดเก็บใน food_type_prices เดิม (price_per_day = ราคาต่อชุด, meals_per_day = 1)
--    จึงผูกบริษัท + ช่วงสัญญา + ประวัติราคาได้เหมือนอาหารทุกประเภท
-- 2) blood_snack_usage — นักเทคนิคการแพทย์งานบริจาคโลหิตลงจำนวนชุดที่ใช้แต่ละวัน
--    ไม่ลบแถว: ยกเลิกด้วย cancelled_at พร้อมเหตุผล (ยอดนี้ใช้เบิกเงิน)
-- รันซ้ำได้

BEGIN;

ALTER TABLE food_types ADD COLUMN IF NOT EXISTS billing_unit text NOT NULL DEFAULT 'meal';
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'food_types_billing_unit_chk') THEN
        ALTER TABLE food_types ADD CONSTRAINT food_types_billing_unit_chk CHECK (billing_unit IN ('meal', 'set'));
    END IF;
END $$;

INSERT INTO food_types (food_type_name, is_active, billing_unit)
SELECT 'ของว่างผู้บริจาคโลหิต', true, 'set'
WHERE NOT EXISTS (SELECT 1 FROM food_types WHERE food_type_name = 'ของว่างผู้บริจาคโลหิต');
UPDATE food_types SET billing_unit = 'set' WHERE food_type_name = 'ของว่างผู้บริจาคโลหิต';

CREATE TABLE IF NOT EXISTS blood_snack_usage (
    usage_id         serial PRIMARY KEY,
    food_type_id     integer NOT NULL REFERENCES food_types (food_type_id),
    use_date         date    NOT NULL,
    quantity         integer NOT NULL CHECK (quantity BETWEEN 1 AND 5000),
    -- ในโรงพยาบาล / ออกหน่วยรับบริจาค (ระบุสถานที่)
    place            text,
    note             text,
    created_by       text    NOT NULL,
    created_by_name  text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_by       text,
    updated_by_name  text,
    updated_at       timestamptz,
    cancelled_at     timestamptz,
    cancelled_by     text,
    cancelled_by_name text,
    cancel_reason    text
);
CREATE INDEX IF NOT EXISTS blood_snack_usage_date_idx ON blood_snack_usage (use_date) WHERE cancelled_at IS NULL;

COMMIT;
