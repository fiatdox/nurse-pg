import { nurse } from '../db';

/**
 * ระดับผู้ป่วยรายเวร (admission_shift_daily_record) — ข้อมูลที่ใช้คิด FTE
 *
 * หนึ่งแถวต่อ (ผู้ป่วยที่ลงทะเบียน · วัน · เวร): severity_level_id (Level 1–5) และ admission_shift_care_level_id (ปกติ/O2/HFNC/Vent)
 * การมีแถว = ผู้ป่วยอยู่ในความดูแลของเวรนั้น (ยอดคงพยาบาล) จึงยกเลิกด้วยการทำเครื่องหมาย ไม่ลบแถวทิ้ง
 *
 * ใช้ร่วมกันระหว่างหน้าบันทึกประจำวัน (/patients/admission-shift-daily-records) และฟอร์มปรอท (/nursing-records/graphic/fte)
 * สองหน้าจึงเขียนกฎเดียวกันลงที่เดียวกัน ค่าที่ลงหน้าหนึ่งเห็นอีกหน้าทันที
 */

export const upsertShiftDailyRecord = async (r: {
    admission_list_id: number; shift_type_id: number; date: string;
    careLevelId: number | null; severityLevelId: number | null;
    hn: string | null; an: string | null; actorUserId: number | null;
}): Promise<'updated' | 'created'> => {
    const existing = await nurse`
        SELECT admission_shift_daily_record FROM admission_shift_daily_record
        WHERE admission_list_id = ${r.admission_list_id}
          AND shift_type_id = ${r.shift_type_id}
          AND record_date = ${r.date}
    `;
    if (existing.length > 0) {
        // ล้าง deleted_* ด้วย เพราะแถวที่เคยยกเลิกไว้ยังอยู่และติด unique key เดิม
        // ถ้าไม่ล้าง พยาบาลที่ลบผิดแล้วจะลงข้อมูลกลับเข้าไปไม่ได้เลย
        await nurse`
            UPDATE admission_shift_daily_record
            SET admission_shift_care_level_id = ${r.careLevelId},
                severity_level_id = ${r.severityLevelId},
                hn = ${r.hn},
                an = ${r.an},
                updated_by = ${r.actorUserId},
                updated_at = NOW(),
                deleted_at = NULL,
                deleted_by = NULL,
                delete_reason = NULL
            WHERE admission_list_id = ${r.admission_list_id}
              AND shift_type_id = ${r.shift_type_id}
              AND record_date = ${r.date}
        `;
        return 'updated';
    }
    await nurse`
        INSERT INTO admission_shift_daily_record
            (admission_list_id, shift_type_id, admission_shift_care_level_id, severity_level_id, record_date, hn, an, recorded_by, created_at)
        VALUES
            (${r.admission_list_id}, ${r.shift_type_id}, ${r.careLevelId}, ${r.severityLevelId}, ${r.date}, ${r.hn}, ${r.an}, ${r.actorUserId}, NOW())
    `;
    return 'created';
};

/**
 * ยกเลิกรายการ (ผู้ป่วยไม่ได้อยู่ในเวรนั้น / ลงผิด) — ทำเครื่องหมาย ไม่ลบ
 * ยอดคงพยาบาลกับ FTE ของเวรนั้นอาจถูกอ้างอิงในรายงานที่ส่งออกไปแล้ว ถ้าลบจริงจะไล่ย้อนไม่ได้
 */
export const softDeleteShiftDailyRecord = async (r: {
    admission_list_id: number; shift_type_id: number; date: string; actorUserId: number | null; reason: string | null;
}): Promise<number> => {
    const removed = await nurse`
        UPDATE admission_shift_daily_record
        SET deleted_at = NOW(),
            deleted_by = ${r.actorUserId},
            delete_reason = ${r.reason}
        WHERE admission_list_id = ${r.admission_list_id}
          AND shift_type_id = ${r.shift_type_id}
          AND record_date = ${r.date}
          AND deleted_at IS NULL
        RETURNING admission_shift_daily_record
    `;
    return removed.length;
};
