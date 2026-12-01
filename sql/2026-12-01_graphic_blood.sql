-- ฟอร์มปรอท: เลือดและส่วนประกอบของเลือดใน I/O รายเวร
-- blood_items = รายการถุงที่ให้ในเวรนั้น [{ product, units, ml }] · blood_ml = รวม ml (นับเป็น intake)
-- blood_loss_ml = เสียเลือด (นับเป็น output)
-- ปลอดภัยที่จะรันซ้ำ (IF NOT EXISTS) · ไม่แตะข้อมูลเดิม

ALTER TABLE nursing_graphic_shift
    ADD COLUMN IF NOT EXISTS blood_ml      integer CHECK (blood_ml BETWEEN 0 AND 20000),
    ADD COLUMN IF NOT EXISTS blood_items   jsonb,
    ADD COLUMN IF NOT EXISTS blood_loss_ml integer CHECK (blood_loss_ml BETWEEN 0 AND 20000);

COMMENT ON COLUMN nursing_graphic_shift.blood_ml IS 'เลือด/ส่วนประกอบของเลือดที่ให้ในเวร (ml) รวมจาก blood_items — นับเป็นสารน้ำเข้า';
COMMENT ON COLUMN nursing_graphic_shift.blood_items IS 'รายการเลือดที่ให้ [{product: PRC|LPRC|LDPRC|PC|LPPC|SDP|FFP|CRYO|CRP|WB, units, ml}]';
COMMENT ON COLUMN nursing_graphic_shift.blood_loss_ml IS 'เสียเลือด (ml) — นับเป็นสารน้ำออก';
