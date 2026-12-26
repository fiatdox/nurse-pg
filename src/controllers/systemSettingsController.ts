import type { Context } from 'elysia';
import { nurse, core_kon } from '../db';

/**
 * ค่าตั้งระดับระบบ
 *
 * เก็บที่เซิร์ฟเวอร์ไม่ใช่ที่เบราว์เซอร์ เพราะต้องมีผลกับทุกคนพร้อมกัน
 * และต้องบังคับใช้ได้จริงแม้ผู้ใช้จะแก้ค่าในเครื่องตัวเอง
 */

/** ผู้ดูแลระบบตามตารางบทบาทใน core_kon (ADMIN = role_id 1) */
export const isAdmin = async (username: unknown): Promise<boolean> => {
    const name = String((username as { username?: unknown } | null)?.username ?? username ?? '').trim();
    if (!name) return false;
    try {
        const rows = await core_kon`
            SELECT 1 FROM user_m_users_roles m
            JOIN users u ON u.id = m.user_id
            JOIN user_roles r ON r.id = m.role_id
            WHERE u.username = ${name} AND r.role_name = 'ADMIN'
            LIMIT 1
        `;
        return rows.length > 0;
    } catch (error) {
        console.error('Check admin error:', error);
        return false;
    }
};

/** อ่านค่าตั้งหนึ่งคีย์ ใช้ภายในโมดูลอื่นได้ด้วย */
export const readSetting = async <T>(key: string, fallback: T): Promise<T> => {
    try {
        const rows = await nurse`SELECT value FROM system_settings WHERE key = ${key} LIMIT 1`;
        return (rows[0]?.value as T) ?? fallback;
    } catch (error) {
        console.error('Read setting error:', error);
        return fallback;
    }
};

/** ผู้ช่วย AI เปิดอยู่ไหม — ปิดไว้ก่อนเสมอเมื่ออ่านค่าไม่ได้ */
export const aiAssistantEnabled = async (): Promise<boolean> => {
    const value = await readSetting<{ enabled?: boolean }>('ai_assistant', { enabled: false });
    return value?.enabled === true;
};

// ---------- อ่านค่าตั้งของผู้ช่วย AI ----------
// ผู้ใช้ทุกคนอ่านได้ เพราะหน้าจอต้องรู้ว่าจะแสดงปุ่มผู้ช่วยหรือไม่
export const getAiSetting = async ({ set, user }: Context & { user: any }) => {
    try {
        const rows = await nurse`
            SELECT value, updated_at, updated_by FROM system_settings WHERE key = 'ai_assistant' LIMIT 1
        `;
        const row = rows[0] as Record<string, unknown> | undefined;
        const value = (row?.value ?? { enabled: false }) as { enabled?: boolean };

        return {
            success: true,
            data: {
                enabled: value.enabled === true,
                updated_at: row?.updated_at ?? null,
                updated_by: row?.updated_by ?? null,
                // บอกหน้าจอว่าคนนี้แก้ได้ไหม จะได้ไม่ต้องเดาเองแล้วโชว์เมนูผิด
                can_manage: await isAdmin(user),
            },
        };
    } catch (error) {
        console.error('Get AI setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

// ---------- เปิด/ปิดผู้ช่วย AI ----------
export const setAiSetting = async ({ body, set, user }: Context & { user: any }) => {
    const payload = (body ?? {}) as Record<string, unknown>;

    if (typeof payload.enabled !== 'boolean') {
        set.status = 400;
        return { success: false, message: 'กรุณาระบุ enabled เป็น true หรือ false' };
    }

    // ตรวจสิทธิ์ที่เซิร์ฟเวอร์เสมอ การซ่อนเมนูฝั่งหน้าจอเป็นแค่ความสะดวก ไม่ใช่การป้องกัน
    if (!(await isAdmin(user))) {
        set.status = 403;
        return { success: false, message: 'เฉพาะผู้ดูแลระบบเท่านั้นที่เปลี่ยนค่านี้ได้' };
    }

    const username = String((user as { username?: unknown })?.username ?? '');

    try {
        const saved = await nurse`
            INSERT INTO system_settings (key, value, description, updated_at, updated_by)
            VALUES ('ai_assistant', ${nurse.json({ enabled: payload.enabled })},
                    'เปิด/ปิดผู้ช่วย AI ทั้งระบบ', ${new Date()}, ${username})
            ON CONFLICT (key) DO UPDATE
            SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
            RETURNING value, updated_at, updated_by
        `;
        const row = saved[0] as Record<string, unknown>;

        return {
            success: true,
            message: payload.enabled ? 'เปิดผู้ช่วย AI แล้ว' : 'ปิดผู้ช่วย AI แล้ว',
            data: {
                enabled: (row.value as { enabled?: boolean })?.enabled === true,
                updated_at: row.updated_at,
                updated_by: row.updated_by,
                can_manage: true,
            },
        };
    } catch (error) {
        console.error('Set AI setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

// ---------- เครื่องมือ OCR ที่ใช้อ่าน HN จากภาพใบสั่งยา ----------

export type OcrEngine = 'tesseract' | 'paddle' | 'paddle_small' | 'paddle_medium';
const OCR_ENGINES: OcrEngine[] = ['tesseract', 'paddle', 'paddle_small', 'paddle_medium'];

const OCR_LABEL: Record<OcrEngine, string> = {
    tesseract: 'Tesseract',
    paddle: 'PaddleOCR (PP-OCRv6 tiny)',
    paddle_small: 'PaddleOCR (PP-OCRv6 small + หมุนภาพ)',
    paddle_medium: 'PaddleOCR (PP-OCRv6 medium + หมุนภาพ)',
};

/** เครื่องมือ OCR ที่ตั้งไว้ — อ่านค่าไม่ได้ใช้ tesseract ซึ่งเป็นตัวเดิมที่ทดสอบกับใบจริงมาแล้ว */
export const rxOcrEngine = async (): Promise<OcrEngine> => {
    const v = await readSetting<{ engine?: string }>('rx_ocr_engine', { engine: 'tesseract' });
    return OCR_ENGINES.includes(v?.engine as OcrEngine) ? (v.engine as OcrEngine) : 'tesseract';
};

/**
 * เครื่องมือไหนพร้อมใช้บนเซิร์ฟเวอร์นี้จริง — ไม่ให้แอดมินเลือกตัวที่ยังไม่ได้ติดตั้ง
 * (เลือกไปก็ถอยไป tesseract ทุกคำขอ แต่หน้าจอจะบอกว่าใช้ตัวใหม่อยู่ ซึ่งหลอกตา)
 */
const ocrAvailability = async (): Promise<Record<OcrEngine, { ok: boolean; reason?: string }>> => {
    const { paddleModelsReady } = await import('../utils/paddleOcr');
    const [tiny, small, medium] = await Promise.all([
        paddleModelsReady('tiny'), paddleModelsReady('small'), paddleModelsReady('medium'),
    ]);
    return {
        tesseract: { ok: true },
        paddle: tiny ? { ok: true } : { ok: false, reason: 'ไม่พบไฟล์โมเดล PP-OCRv6 tiny ใน assets/paddleocr' },
        paddle_small: small ? { ok: true } : { ok: false, reason: 'ไม่พบไฟล์โมเดล PP-OCRv6 small ใน assets/paddleocr' },
        paddle_medium: medium
            ? { ok: true }
            : { ok: false, reason: 'ยังไม่ได้ดาวน์โหลดโมเดล PP-OCRv6 medium ลง assets/paddleocr (ดู INSTALL.md)' },
    };
};

export const getOcrSetting = async ({ set, user }: Context & { user: any }) => {
    try {
        const rows = await nurse`
            SELECT value, updated_at, updated_by FROM system_settings WHERE key = 'rx_ocr_engine' LIMIT 1
        `;
        const row = rows[0] as Record<string, unknown> | undefined;
        return {
            success: true,
            data: {
                engine: await rxOcrEngine(),
                available: await ocrAvailability(),
                updated_at: row?.updated_at ?? null,
                updated_by: row?.updated_by ?? null,
                can_manage: await isAdmin(user),
            },
        };
    } catch (error) {
        console.error('Get OCR setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

export const setOcrSetting = async ({ body, set, user }: Context & { user: any }) => {
    const engine = String((body as { engine?: unknown } | undefined)?.engine ?? '') as OcrEngine;
    if (!OCR_ENGINES.includes(engine)) {
        set.status = 400;
        return { success: false, message: `engine ต้องเป็น ${OCR_ENGINES.join(' / ')}` };
    }
    if (!(await isAdmin(user))) {
        set.status = 403;
        return { success: false, message: 'เฉพาะผู้ดูแลระบบเท่านั้นที่เปลี่ยนค่านี้ได้' };
    }
    const available = await ocrAvailability();
    if (!available[engine].ok) {
        set.status = 409;
        return { success: false, message: `${OCR_LABEL[engine]} ยังใช้ไม่ได้: ${available[engine].reason ?? ''}` };
    }
    const username = String((user as { username?: unknown })?.username ?? '');
    try {
        const saved = await nurse`
            INSERT INTO system_settings (key, value, description, updated_at, updated_by)
            VALUES ('rx_ocr_engine', ${nurse.json({ engine })},
                    'เครื่องมือ OCR อ่าน HN จากภาพใบสั่งยา (tesseract / paddle / paddle_small / paddle_medium)', ${new Date()}, ${username})
            ON CONFLICT (key) DO UPDATE
            SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
            RETURNING updated_at, updated_by
        `;
        const row = saved[0] as Record<string, unknown>;
        return {
            success: true,
            message: `เปลี่ยนเป็น ${OCR_LABEL[engine]} แล้ว`,
            data: { engine, available, updated_at: row.updated_at, updated_by: row.updated_by, can_manage: true },
        };
    } catch (error) {
        console.error('Set OCR setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

// ---------- วิธีแสดงไฟล์ใบสั่งยาที่มีหลายไฟล์ ----------
/*
  tabs  = แถบ "หน้า 1 / หน้า 2" ดูทีละไฟล์ (แบบเดิม)
  stack = ทุกไฟล์เรียงต่อกันลงมาในช่องเดียว เลื่อนอ่านต่อเนื่องได้ ไม่ต้องกดสลับ
  มีผลกับตัวดูไฟล์ทุกหน้า (คิวห้องยา · หอผู้ป่วย · ใส่ HN ใบที่ขาด HN)
*/
export type RxFileView = 'tabs' | 'stack';
const RX_FILE_VIEWS: RxFileView[] = ['tabs', 'stack'];

/** อ่านค่าไม่ได้ = แบบแท็บ ซึ่งเป็นแบบเดิมที่ทุกคนคุ้นแล้ว */
export const rxFileView = async (): Promise<RxFileView> => {
    const v = await readSetting<{ mode?: string }>('rx_file_view', { mode: 'tabs' });
    return RX_FILE_VIEWS.includes(v?.mode as RxFileView) ? (v.mode as RxFileView) : 'tabs';
};

// ผู้ใช้ทุกคนอ่านได้ เพราะตัวดูไฟล์ต้องรู้ว่าจะวางไฟล์แบบไหน
export const getRxFileViewSetting = async ({ set, user }: Context & { user: any }) => {
    try {
        const rows = await nurse`
            SELECT updated_at, updated_by FROM system_settings WHERE key = 'rx_file_view' LIMIT 1
        `;
        const row = rows[0] as Record<string, unknown> | undefined;
        return {
            success: true,
            data: {
                mode: await rxFileView(),
                updated_at: row?.updated_at ?? null,
                updated_by: row?.updated_by ?? null,
                can_manage: await isAdmin(user),
            },
        };
    } catch (error) {
        console.error('Get rx file view setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

export const setRxFileViewSetting = async ({ body, set, user }: Context & { user: any }) => {
    const mode = String((body as { mode?: unknown } | undefined)?.mode ?? '') as RxFileView;
    if (!RX_FILE_VIEWS.includes(mode)) {
        set.status = 400;
        return { success: false, message: 'mode ต้องเป็น tabs หรือ stack' };
    }
    if (!(await isAdmin(user))) {
        set.status = 403;
        return { success: false, message: 'เฉพาะผู้ดูแลระบบเท่านั้นที่เปลี่ยนค่านี้ได้' };
    }
    const username = String((user as { username?: unknown })?.username ?? '');
    try {
        const saved = await nurse`
            INSERT INTO system_settings (key, value, description, updated_at, updated_by)
            VALUES ('rx_file_view', ${nurse.json({ mode })},
                    'วิธีแสดงไฟล์ใบสั่งยาที่มีหลายไฟล์ (tabs = แท็บทีละไฟล์ / stack = เรียงต่อกัน)', ${new Date()}, ${username})
            ON CONFLICT (key) DO UPDATE
            SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
            RETURNING updated_at, updated_by
        `;
        const row = saved[0] as Record<string, unknown>;
        return {
            success: true,
            message: mode === 'stack' ? 'เปลี่ยนเป็นแบบเรียงต่อกันแล้ว' : 'เปลี่ยนเป็นแบบแท็บแล้ว',
            data: { mode, updated_at: row.updated_at, updated_by: row.updated_by, can_manage: true },
        };
    } catch (error) {
        console.error('Set rx file view setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

// ---------- ตำแหน่งตรา "สแกน" บนไฟล์ใบสั่งยา ----------
/*
  เก็บเป็นมิลลิเมตรบนกระดาษ A4 (กว้าง 210 มม.) ให้แอดมินนึกภาพออก
  หน้าส่งใบสั่งยาอ่านค่านี้แล้วประทับตราลงไฟล์ตอนส่ง ตัวดูไฟล์ใช้ค่าเดียวกันวาดตราให้ใบเก่าที่ยังไม่มีตรา
  เปลี่ยนค่าแล้วมีผลกับใบที่ส่งหลังจากนี้ ใบที่ส่งไปแล้วมีตราฝังในไฟล์ตามตำแหน่งเดิม
*/
export interface RxStampPos { left_mm: number; top_mm: number; size_mm: number }
const RX_STAMP_DEFAULT: RxStampPos = { left_mm: 10.9, top_mm: 4.2, size_mm: 6.7 };
const RX_STAMP_LIMITS: Record<keyof RxStampPos, [number, number]> = {
    left_mm: [0, 180],
    top_mm: [0, 260],
    size_mm: [4, 20],
};

/** ค่าเสีย/นอกช่วง ใช้ค่าเริ่มต้นของช่องนั้น ปัดทศนิยม 1 ตำแหน่ง */
const cleanStampPos = (v: Partial<Record<keyof RxStampPos, unknown>> | null | undefined): RxStampPos => {
    const out = { ...RX_STAMP_DEFAULT };
    for (const k of Object.keys(RX_STAMP_LIMITS) as (keyof RxStampPos)[]) {
        const n = Number(v?.[k]);
        const [min, max] = RX_STAMP_LIMITS[k];
        if (Number.isFinite(n) && n >= min && n <= max) out[k] = Math.round(n * 10) / 10;
    }
    return out;
};

export const rxStampPos = async (): Promise<RxStampPos> =>
    cleanStampPos(await readSetting<Partial<RxStampPos> | null>('rx_stamp', null));

// ทุกคนอ่านได้ เพราะหน้าส่งใบและตัวดูไฟล์ต้องรู้ว่าจะวางตราตรงไหน
export const getRxStampSetting = async ({ set, user }: Context & { user: any }) => {
    try {
        const rows = await nurse`
            SELECT updated_at, updated_by FROM system_settings WHERE key = 'rx_stamp' LIMIT 1
        `;
        const row = rows[0] as Record<string, unknown> | undefined;
        return {
            success: true,
            data: {
                ...(await rxStampPos()),
                defaults: RX_STAMP_DEFAULT,
                updated_at: row?.updated_at ?? null,
                updated_by: row?.updated_by ?? null,
                can_manage: await isAdmin(user),
            },
        };
    } catch (error) {
        console.error('Get rx stamp setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

export const setRxStampSetting = async ({ body, set, user }: Context & { user: any }) => {
    const b = (body ?? {}) as Record<string, unknown>;
    for (const k of Object.keys(RX_STAMP_LIMITS) as (keyof RxStampPos)[]) {
        const n = Number(b[k]);
        const [min, max] = RX_STAMP_LIMITS[k];
        if (!Number.isFinite(n) || n < min || n > max) {
            set.status = 400;
            return { success: false, message: `${k} ต้องอยู่ระหว่าง ${min}–${max} มม.` };
        }
    }
    if (!(await isAdmin(user))) {
        set.status = 403;
        return { success: false, message: 'เฉพาะผู้ดูแลระบบเท่านั้นที่เปลี่ยนค่านี้ได้' };
    }
    const pos = cleanStampPos(b);
    const username = String((user as { username?: unknown })?.username ?? '');
    try {
        const saved = await nurse`
            INSERT INTO system_settings (key, value, description, updated_at, updated_by)
            VALUES ('rx_stamp', ${nurse.json({ ...pos })},
                    'ตำแหน่งตรา "สแกน" บนไฟล์ใบสั่งยา (มม. บน A4: left_mm / top_mm / size_mm)', ${new Date()}, ${username})
            ON CONFLICT (key) DO UPDATE
            SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
            RETURNING updated_at, updated_by
        `;
        const row = saved[0] as Record<string, unknown>;
        return {
            success: true,
            message: 'บันทึกตำแหน่งตราแล้ว มีผลกับใบที่ส่งหลังจากนี้',
            data: { ...pos, defaults: RX_STAMP_DEFAULT, updated_at: row.updated_at, updated_by: row.updated_by, can_manage: true },
        };
    } catch (error) {
        console.error('Set rx stamp setting error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};
