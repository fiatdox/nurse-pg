import type { Context } from 'elysia';
import { nurse } from '../db';

/**
 * ค่าจาก central monitor (central_monitor_vital — รับ HL7 ORU^R01 จากเครื่องข้างเตียง) ของผู้ป่วยหนึ่ง AN ในช่วงเวลาหนึ่ง
 *
 * ใช้ตอนคลิกช่องเวลา (4 ชม.) ในฟอร์มปรอท: ฟอร์มสัญญาณชีพดึงค่าของนาทีที่เลือกมาเติมให้ พยาบาลตรวจแล้วกดบันทึกเอง
 * ไม่บันทึกอะไรเอง — ค่า monitor เป็นแค่ตัวช่วยกรอก สิ่งที่อยู่ในเวชระเบียนคือที่พยาบาลยืนยันแล้ว
 *
 * ผูกกับผู้ป่วยด้วย vn (HL7 PV1-19 = AN) หรือ HN ในช่วงที่นอนอยู่ (บางเครื่องไม่ได้ส่ง AN มา)
 * เวลาในตารางเป็นเวลาท้องถิ่นไม่มีโซน — ส่งพารามิเตอร์เป็น text แล้ว cast เอง (driver แปลงสตริงเป็น UTC ถ้าปล่อยให้เดาชนิด)
 */

const isLocalDateTime = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s);
const MAX_HOURS = 24;

export const getMonitorVitals = async ({ params, query, set }: Context) => {
    const an = String((params as { an?: string }).an ?? '').trim();
    const q = (query ?? {}) as { from?: string; to?: string };
    if (!an || !isLocalDateTime(q.from) || !isLocalDateTime(q.to)) {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุ AN และช่วงเวลา (YYYY-MM-DD HH:mm)' };
    }
    const from = q.from.replace('T', ' ');
    const to = q.to.replace('T', ' ');

    try {
        const span = await nurse`SELECT EXTRACT(EPOCH FROM (${to}::text::timestamp - ${from}::text::timestamp)) / 3600 AS h`;
        const hours = Number(span[0]?.h);
        if (!(hours > 0) || hours > MAX_HOURS) {
            set.status = 400;
            return { success: false, message: `ช่วงเวลาต้องไม่เกิน ${MAX_HOURS} ชั่วโมง` };
        }

        const rows = await nurse`
            SELECT TO_CHAR(v.observed_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS at,
                   v.hr::float8 AS hr, v.pulse::float8 AS pulse, v.spo2::float8 AS spo2, v.rr::float8 AS rr,
                   v.nbp_s::float8 AS nbp_s, v.nbp_d::float8 AS nbp_d, v.nbp_m::float8 AS nbp_m,
                   v.abp_s::float8 AS abp_s, v.abp_d::float8 AS abp_d, v.temp::float8 AS temp, v.etco2::float8 AS etco2,
                   v.rhythm, v.ward_code, v.bed, v.location
            FROM central_monitor_vital v
            WHERE v.observed_at >= ${from}::text::timestamp AND v.observed_at < ${to}::text::timestamp
              AND (v.vn = ${an} OR EXISTS (
                    SELECT 1 FROM admission_list al
                    WHERE al.an = ${an} AND al.hn = v.hn
                      AND v.observed_at >= al.reg_datetime
                      AND (al.discharge_datetime IS NULL OR v.observed_at <= al.discharge_datetime)))
            ORDER BY v.observed_at`;

        return { success: true, data: rows };
    } catch (error) {
        if ((error as { code?: string })?.code === '42P01') {
            // ยังไม่มีตาราง (ยังไม่ได้ต่อ central monitor) — หน้าจอแค่ไม่มีค่าให้เลือก
            return { success: true, data: [], monitor_ready: false };
        }
        console.error('Get monitor vitals error:', error);
        set.status = 500;
        return { success: false, message: 'โหลดค่าจาก monitor ไม่สำเร็จ' };
    }
};
