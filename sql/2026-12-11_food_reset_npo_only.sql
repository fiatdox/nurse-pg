-- ล้างประวัติการสั่งอาหารทั้งหมด และให้เมนูที่สั่งได้เหลือเฉพาะ NPO (งดอาหาร)
--
-- ผลกระทบ: ใบสรุปครัว ฉลาก รายงานบริษัทอาหาร และยอดค่าอาหารย้อนหลังทุกวันจะว่าง
-- ไม่แตะ: food_types, food_type_prices (ราคาตามสัญญา), blood_snack_usage (ของว่างผู้บริจาคโลหิต)
--
-- สำรองข้อมูลไว้ก่อนในตาราง *_bak_20261211 ถ้าต้องการกู้คืน:
--   INSERT INTO food_orders SELECT * FROM food_orders_bak_20261211;
--   UPDATE food_items f SET is_active = b.is_active FROM food_items_bak_20261211 b WHERE b.food_item_id = f.food_item_id;
-- เมื่อแน่ใจแล้วค่อย DROP ตารางสำรองทั้งสอง

BEGIN;

-- 1) สำรอง
CREATE TABLE food_orders_bak_20261211 AS SELECT * FROM food_orders;
CREATE TABLE food_items_bak_20261211  AS SELECT * FROM food_items;

-- 2) ลบประวัติการสั่งอาหารทั้งหมด
DELETE FROM food_orders;

-- 3) ปิดเมนูทุกรายการที่ไม่ใช่ NPO (food_type_id = 9 ตาม NPO_FOOD_TYPE_ID)
--    ใช้ปิดแทนการลบแถว: เมนูหายจากหน้าสั่งอาหารทันที แต่เปิดกลับได้จากหน้าจัดการเมนู
UPDATE food_items
SET is_active       = NULL
   ,updated_at      = NOW()
   ,updated_by_name = 'ล้างระบบ 2026-12-11 (เหลือเฉพาะ NPO)'
WHERE COALESCE(food_type_id, 0) <> 9;

-- 4) ให้แน่ใจว่าเมนู NPO เปิดอยู่
UPDATE food_items SET is_active = 'Y', updated_at = NOW()
WHERE food_type_id = 9 AND is_active IS DISTINCT FROM 'Y';

-- ตรวจผลก่อน COMMIT: ต้องได้ orders = 0 และเมนูที่เปิดเป็น NPO ทั้งหมด
SELECT (SELECT count(*) FROM food_orders)                                         AS orders_left,
       (SELECT count(*) FROM food_orders_bak_20261211)                            AS orders_backed_up,
       (SELECT count(*) FROM food_items WHERE is_active = 'Y')                    AS active_menus,
       (SELECT count(*) FROM food_items WHERE is_active = 'Y' AND food_type_id <> 9) AS active_non_npo;

COMMIT;
