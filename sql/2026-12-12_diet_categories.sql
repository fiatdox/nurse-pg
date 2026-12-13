-- หมวดอาหารเฉพาะโรค (เบาหวาน / จืด / เก๊าต์ / Low fat) ของเมนูอาหาร
-- ฐานข้อมูล: nurse
/*
  ทำไมแยกเป็นตาราง ไม่อ่านจากชื่อเมนู

  ชื่อเมนูมีหมวดต่อท้ายไว้ให้อ่านบนฉลาก เช่น "ข้าวต้มปลา เบาหวาน (สามัญ)"
  แต่การนับยอดตามหมวดจากชื่อจะพังเงียบ ๆ ถ้าสะกดต่างไป (เหมือนที่เคยเกิดกับวงเล็บประเภทห้อง)
  หมวดจึงเก็บเป็นรหัสในตารางเชื่อม และหนึ่งเมนูมีได้หลายหมวด เช่น เบาหวาน + Low fat

  เมนูที่ไม่มีหมวดเลย = อาหารทั่วไป
  ไม่แตะ food_types / food_type_prices: หมวดโรคไม่เกี่ยวกับการคิดเงิน ราคายังคิดตามประเภทห้อง
*/

BEGIN;

CREATE TABLE IF NOT EXISTS diet_categories (
     diet_category_id smallserial PRIMARY KEY
    ,name             varchar(50) NOT NULL UNIQUE
    ,sort_order       smallint    NOT NULL DEFAULT 0
    ,is_active        boolean     NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS food_item_diet_categories (
     food_item_id     integer  NOT NULL REFERENCES food_items (food_item_id) ON DELETE CASCADE
    ,diet_category_id smallint NOT NULL REFERENCES diet_categories (diet_category_id)
    ,PRIMARY KEY (food_item_id, diet_category_id)
);

CREATE INDEX IF NOT EXISTS ix_fidc_category ON food_item_diet_categories (diet_category_id);

INSERT INTO diet_categories (name, sort_order) VALUES
     ('เบาหวาน', 1)
    ,('จืด',     2)
    ,('เก๊าต์',   3)
    ,('Low fat', 4)
ON CONFLICT (name) DO NOTHING;

COMMENT ON TABLE diet_categories           IS 'หมวดอาหารเฉพาะโรค ใช้กรองเมนูตอนสั่งและแยกวิเคราะห์ยอด ไม่เกี่ยวกับราคา';
COMMENT ON TABLE food_item_diet_categories IS 'เมนู ↔ หมวดอาหารเฉพาะโรค (หลายหมวดต่อเมนูได้) เมนูที่ไม่มีแถว = อาหารทั่วไป';

COMMIT;
