import { nurse } from '../db';

/**
 * งานเฉพาะกิจ (หมวดเมนู "งานเฉพาะกิจ") — ผู้รับผิดชอบที่ผู้ดูแลระบบกำหนดเอง
 *
 * ต่างจากกลุ่มผู้ใช้ (userGroup) ที่มาจากกลุ่มงานใน core_kon เพราะงานพวกนี้เป็นบทบาทเฉพาะคน
 * เช่น Case Manager ของ NSTE-CARE อาจเป็นพยาบาลหอไหนก็ได้ ไม่มีกลุ่มงานบอก
 * ระบบใหม่ในหมวดนี้เพิ่ม task_key ของตัวเองใน TASKS แล้วใช้ตารางเดียวกัน
 */
export const TASKS = {
    nste_cm: { label: 'Case Manager · NSTE-CARE', system: 'NSTE-CARE' },
    /* ตั้งค่าห้อง/อุปกรณ์/ประเภทเคส/บุคลากร/ทีมของระบบจองห้องผ่าตัด (จองเองได้ทุกคนในกลุ่มงานพยาบาลอยู่แล้ว) */
    or_manager: { label: 'ผู้ดูแลห้องผ่าตัด · จองห้องผ่าตัด', system: 'จองห้องผ่าตัด' },
} as const;

export type TaskKey = keyof typeof TASKS;

export const isTaskKey = (v: unknown): v is TaskKey => typeof v === 'string' && v in TASKS;

const missingSchema = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code ?? ''));

/** งานเฉพาะกิจที่ผู้ใช้คนนี้รับผิดชอบอยู่ · ยังไม่รัน SQL = ไม่มี */
export const tasksOf = async (username: string | null | undefined): Promise<TaskKey[]> => {
    if (!username) return [];
    try {
        const rows = await nurse`
            SELECT task_key FROM special_task_members
            WHERE username = ${username} AND is_active`;
        return rows.map(r => String(r.task_key)).filter(isTaskKey);
    } catch (e) {
        if (missingSchema(e)) return [];
        throw e;
    }
};
