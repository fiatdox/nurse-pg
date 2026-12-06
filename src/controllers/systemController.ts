import { Context } from 'elysia';
import { nurse } from '../db';
import { sanitizeHTML } from '../utils/sanitize';
import { wardUnits, groupInfo } from '../utils/wardGroup';



/**
 * หอผู้ป่วยแบบนับเป็นหน่วย — หอที่ใช้พยาบาลทีมเดียวกัน (ward.fte_group) รวมเป็นตัวเลือกเดียว
 * ใช้กับหน้าที่ทำงานกับ "ทีมพยาบาล" เช่นจัดตารางเวร ไม่ใช่หน้าที่ลงข้อมูลผู้ป่วยตามห้องจริง
 */
export const getWardUnits = async ({ set }: Context) => {
    try {
        const units = (await wardUnits(null)).map(groupInfo);
        return { success: true, data: units.sort((a, b) => (a.label ?? '').localeCompare(b.label ?? '', 'th')) };
    } catch (error) {
        console.error('Get ward units error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

const missingColumn = (e: unknown) => (e as { code?: string })?.code === '42703';

/*
  รายชื่อหอผู้ป่วย
  หน่วยงานที่ใช้แค่ส่งใบสั่งยา (ward.rx_only เช่นงานเคมีบำบัด OPD) ไม่มี his_code ใน HIS
  ส่งให้เฉพาะหน้าที่ขอ ?scope=rx (ส่งใบสั่งยา คิวห้องยา ตั้งค่าเคมีบำบัด) หน้าอื่นเห็นแต่หอผู้ป่วยในเหมือนเดิม
  ยังไม่รัน sql/2026-12-06_ward_rx_only.sql (ไม่มีคอลัมน์) = ทำงานแบบเดิม
*/
export const getWardsV1 = async ({ set, query }: Context) => {
    const rx = query?.scope === 'rx';
    try {
        const rows = await nurse`
            SELECT ward, ward_name, his_code, is_labor_room, is_active, general, crisis, bed, rx_only
            FROM ward WHERE is_active = 'Y' ${rx ? nurse`` : nurse`AND NOT rx_only`}
            ORDER BY ward_name ASC`
            .catch(e => {
                if (!missingColumn(e)) throw e;
                return nurse`SELECT ward, ward_name, his_code, is_labor_room, is_active, general, crisis, bed FROM ward WHERE is_active = 'Y' ORDER BY ward_name ASC`;
            });
        return {
            success: true,
            // ป้องกันการโจมตีแบบ XSS โดยการลบแท็ก HTML ออกจากชื่อหอผู้ป่วย
            data: rows.map(row => ({
                ...row,
                ward_name: sanitizeHTML(row.ward_name)
            }))
        };
    } catch (error) {
        console.error('Get wards error:', error);
        set.status = 500;
        return {
            success: false,
            message: 'Internal Server Error'
        };
    }
};

export const getSpclty = async ({ set }: Context) => {
    try {
        /*
          ส่ง code ออกไปด้วย เพราะเป็นรหัสเดียวกับ ipt.spclty ของ HIS
          หน้าลงทะเบียนใช้ตัวนี้แปลงค่าที่ HIS บันทึกไว้ กลับมาเป็นตัวเลือกในรายการ
          ถ้าไม่ส่ง หน้าจอจะเทียบกับอะไรไม่ได้เลย เพราะรหัสสองฝั่งคนละชุดกัน
          (ฝั่งนี้ 1-12 ฝั่ง HIS เป็น 01-43 และรหัสที่เลขชนกันคนละแผนกกัน)

          เรียงจากน้อยไปมาก ของเดิมเป็น DESC ทำให้รายการไล่จาก อ ย้อนขึ้นไป ก
        */
        const rows = await nurse`SELECT spclty, code, name FROM spclty WHERE is_active = 'Y' ORDER BY name ASC`;
        return {
            success: true,
            // ป้องกันการโจมตีแบบ XSS โดยการลบแท็ก HTML ออกจากชื่อหอผู้ป่วย
            data: rows.map(row => ({
                ...row,
                name: sanitizeHTML(row.name)
            }))
        };
    } catch (error) {
        console.error('Get spclty error:', error);
        set.status = 500;
        return {
            success: false,
            message: 'Internal Server Error'
        };
    }
};

export const getAdmissionType = async ({ set }: Context) => {
    try {
        const rows = await nurse`SELECT admission_type_id, admission_type_name FROM admission_types ORDER BY admission_type_name DESC`;
        return {
            success: true,
            // ป้องกันการโจมตีแบบ XSS โดยการลบแท็ก HTML ออกจากชื่อหอผู้ป่วย
            data: rows.map(row => ({
                ...row,
                admission_type_name: sanitizeHTML(row.admission_type_name)
            }))
        };
    } catch (error) {
        console.error('Get admission types error:', error);
        set.status = 500;
        return {
            success: false,
            message: 'Internal Server Error'
        };
    }
};

export const getAdmissionSeverityLV = async ({ set }: Context) => {
    try {
        const rows = await nurse`SELECT severity_level_id, severity_level_name FROM admission_severity_level ORDER BY severity_level_name DESC`;
        return {
            success: true,
            // ป้องกันการโจมตีแบบ XSS โดยการลบแท็ก HTML ออกจากชื่อหอผู้ป่วย
            data: rows.map(row => ({
                ...row,
                severity_level_name: sanitizeHTML(row.severity_level_name)
            }))
        };
    } catch (error) {
        console.error('Get admission severity levels error:', error);
        set.status = 500;
        return {
            success: false,
            message: 'Internal Server Error'
        };
    }
};

//ประเภทเวร
export const getAdmissionChangeShiftTypes= async ({ set }: Context) => {
    try {
        const rows = await nurse`select admission_change_shift_type_id,shift_name from admission_change_shift_types`;
        
        return {
            success: true,
            // ป้องกันการโจมตีแบบ XSS โดยการลบแท็ก HTML ออกจากชื่อหอผู้ป่วย
            data: rows.map(row => ({
                ...row,
                shift_name: sanitizeHTML(row.shift_name)
            }))
        };
    } catch (error) {
        console.error('Get admission change shift types error:', error);
        set.status = 500;
        return {
            success: false,
            message: 'Internal Server Error'
        };
    }
};

// ระดับการดูแลผู้ป่วยในเวร
export const getAdmissionShiftCareLevels = async ({ set }: Context) => {
    try {
        const rows = await nurse`SELECT admission_shift_care_level_id, name FROM admission_shift_care_levels WHERE is_active = 'Y'`

        return {
            success: true,
            data: rows.map(row => ({
                ...row,
                name: sanitizeHTML(row.name)
            }))
        };
    } catch (error) {
        console.error('Get admission shift care levels error:', error);
        set.status = 500;
        return {
            success: false,
            message: 'Internal Server Error'
        };
    }
};
