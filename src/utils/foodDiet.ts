import { nurse } from '../db';

/**
 * หมวดอาหารเฉพาะโรคของเมนู (เบาหวาน จืด เก๊าต์ Low fat ...) จากตาราง food_item_diet_categories
 *
 * อ่านจากตารางผูกหมวด ไม่ตัดคำจากชื่อเมนู เพราะชื่อเมนูพิมพ์อิสระ อาจสะกดต่างกันได้
 * ใช้ในคิวรีที่มีตาราง food_items ชื่อย่อ fi เท่านั้น ได้ค่าเป็นอาร์เรย์ชื่อหมวด (เมนูทั่วไปได้อาร์เรย์ว่าง)
 * สร้าง fragment ใหม่ทุกครั้งที่เรียก ห้ามเก็บ fragment ไว้ใช้ซ้ำข้ามคิวรี
 */
export const dietCatsOfFi = () => nurse`(
    SELECT COALESCE(array_agg(dc.name ORDER BY dc.sort_order, dc.diet_category_id), '{}')
    FROM food_item_diet_categories x
    JOIN diet_categories dc ON dc.diet_category_id = x.diet_category_id
    WHERE x.food_item_id = fi.food_item_id
)`;

/** ล้างแท็กในชื่อหมวดก่อนส่งออก (ชื่อหมวดแอดมินพิมพ์เองได้) */
export const cleanCats = (v: unknown, clean: (s: string) => string): string[] =>
    Array.isArray(v) ? v.map(x => clean(String(x))) : [];
