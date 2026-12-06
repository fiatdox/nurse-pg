-- หน่วยงานที่ใช้แค่ส่งใบสั่งยา (ไม่ใช่หอผู้ป่วยใน) + เพิ่มงานเคมีบำบัด
-- ฐานข้อมูล: nurse

/*
  งานเคมีบำบัดเป็นหน่วย OPD แต่ต้องส่งใบสั่งยาให้ห้องยา
  rx_orders.ward อ้างตาราง ward (FK) จึงต้องมีแถวในตารางนี้

  ถ้าเพิ่มเป็นหอธรรมดา หน่วยนี้จะโผล่ในทุกหน้าที่เลือกหอ (ทะเบียนผู้ป่วย รับผู้ป่วย สั่งอาหาร FTE จัดเวร ...)
  ซึ่งดึงข้อมูลจาก HIS ด้วย his_code ของหอ หน่วย OPD ไม่มีรหัสนี้ เลือกแล้วได้หน้าว่าง

  rx_only = true  → /system/wardsV1 ส่งให้เฉพาะหน้าที่ขอ ?scope=rx
                    (หน้าส่งใบสั่งยา คิวห้องยา ตั้งค่าใบสั่งยาเคมีบำบัด)
                    และไม่นับเป็นหน่วยใน FTE / จัดเวร
  หอเดิมทุกหอเป็น false ไม่มีอะไรเปลี่ยน

  หลังรันแล้ว แอดมินไปที่เมนู "ใบสั่งยาเคมีบำบัด" เลือกหน่วยนี้และแผนก HOSxP

  ทั้งไฟล์อยู่ใน transaction ถ้า INSERT ติดคอลัมน์บังคับที่ไม่ได้ใส่ จะ error และไม่มีอะไรเปลี่ยน
  รันซ้ำได้ (ไม่เพิ่มแถวซ้ำ)
*/

BEGIN;

ALTER TABLE ward ADD COLUMN IF NOT EXISTS rx_only boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN ward.rx_only IS
    'true = หน่วยงานที่ใช้แค่ส่งใบสั่งยา (เช่นงานเคมีบำบัด OPD) ไม่ขึ้นในหน้าหอผู้ป่วยใน/FTE/จัดเวร';

-- เลขหอถัดจากเลขสูงสุด · his_code ว่าง เพราะไม่ใช่หอใน HOSxP
INSERT INTO ward (ward, ward_name, his_code, is_active, is_labor_room, rx_only)
SELECT COALESCE(MAX(ward), 0) + 1, 'งานเคมีบำบัด', NULL, 'Y', 'N', true
FROM ward
HAVING NOT EXISTS (SELECT 1 FROM ward WHERE ward_name = 'งานเคมีบำบัด');

-- ดูผลก่อน COMMIT
SELECT ward, ward_name, his_code, is_active, rx_only FROM ward WHERE rx_only;

COMMIT;
