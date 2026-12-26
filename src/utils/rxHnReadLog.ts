import { nurse } from '../db';

/**
 * บันทึกสถิติการอ่าน HN หนึ่งครั้ง (ตาราง rx_hn_read_log)
 *
 * เขียนแบบไม่รอผล: เก็บสถิติล้มต้องไม่ทำให้พยาบาลอ่าน HN ไม่ได้
 * ยังไม่ได้รัน sql/2026-12-02_rx_hn_read_log.sql = ข้ามเงียบ ๆ (เตือนครั้งเดียว)
 */

export type ReadOutcome =
    | 'auto' | 'multi' | 'other_ward' | 'no_match' | 'no_digits'
    | 'ocr_failed' | 'timeout' | 'unavailable' | 'his_down' | 'client_error';

export interface ReadLogRow {
    username?: string | null;
    ward?: number | null;
    ip?: string | null;
    user_agent?: string | null;
    device_id?: string | null;
    client_prep_ms?: number | null;
    client_cores?: number | null;
    client_mem_gb?: number | null;
    client_source?: string | null;
    client_stage?: string | null;
    client_error?: string | null;
    engine?: string | null;
    region?: string | null;
    queue_depth?: number | null;
    queue_wait_ms?: number | null;
    roi_ms?: number | null;
    full_ms?: number | null;
    total_ms?: number | null;
    cpu_before?: number | null;
    cpu_during?: number | null;
    proc_cpu_during?: number | null;
    mem_free_mb?: number | null;
    rss_mb?: number | null;
    timed_out?: boolean;
    ocr_failed?: boolean;
    ocr_unavailable?: boolean;
    his_down?: boolean;
    candidates?: number | null;
    in_ward?: number | null;
    outcome: ReadOutcome;
}

let warnedMissing = false;

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const int = (v: unknown, min: number, max: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && v !== null && v !== undefined && v !== '' ? Math.max(min, Math.min(max, n)) : null;
};

export const writeReadLog = (r: ReadLogRow) => {
    const memGb = Number(r.client_mem_gb);
    nurse`
        INSERT INTO rx_hn_read_log ${nurse({
            at: new Date(),
            username: str(r.username, 100),
            ward: int(r.ward, 0, 2147483647),
            ip: str(r.ip, 64),
            user_agent: str(r.user_agent, 255),
            device_id: r.device_id && /^[A-Za-z0-9-]{8,64}$/.test(r.device_id) ? r.device_id : null,
            client_prep_ms: int(r.client_prep_ms, 0, 600000),
            client_cores: int(r.client_cores, 0, 1024),
            client_mem_gb: Number.isFinite(memGb) && memGb > 0 && memGb < 1000 ? Math.round(memGb * 10) / 10 : null,
            client_source: r.client_source === 'pdf_text' || r.client_source === 'barcode' ? r.client_source : null,
            client_stage: r.client_stage === 'prepare' || r.client_stage === 'request' ? r.client_stage : null,
            client_error: str(r.client_error, 200),
            engine: r.engine && ['tesseract', 'paddle', 'paddle_s', 'paddle_m'].includes(r.engine) ? r.engine : null,
            region: r.region === 'roi' || r.region === 'full' ? r.region : null,
            queue_depth: int(r.queue_depth, 0, 32767),
            queue_wait_ms: int(r.queue_wait_ms, 0, 2147483647),
            roi_ms: int(r.roi_ms, 0, 2147483647),
            full_ms: int(r.full_ms, 0, 2147483647),
            total_ms: int(r.total_ms, 0, 2147483647),
            cpu_before: int(r.cpu_before, 0, 100),
            cpu_during: int(r.cpu_during, 0, 100),
            proc_cpu_during: int(r.proc_cpu_during, 0, 100),
            mem_free_mb: int(r.mem_free_mb, 0, 2147483647),
            rss_mb: int(r.rss_mb, 0, 2147483647),
            timed_out: !!r.timed_out,
            ocr_failed: !!r.ocr_failed,
            ocr_unavailable: !!r.ocr_unavailable,
            his_down: !!r.his_down,
            candidates: int(r.candidates, 0, 32767),
            in_ward: int(r.in_ward, 0, 32767),
            outcome: r.outcome,
        })}`.catch((err: { code?: string }) => {
        if (err?.code === '42P01') {
            if (!warnedMissing) {
                warnedMissing = true;
                console.warn('rx_hn_read_log ยังไม่ถูกสร้าง (รัน sql/2026-12-02_rx_hn_read_log.sql) — ยังไม่เก็บสถิติการอ่าน HN');
            }
            return;
        }
        console.error('HN read log error:', err);
    });
};

/** ข้อมูลเครื่อง client ที่หน้าจอส่งมากับคำขอ (ทุกช่องไม่บังคับ) */
export const clientFields = (b: Record<string, unknown>) => ({
    device_id: typeof b.device_id === 'string' ? b.device_id : null,
    client_prep_ms: b.client_prep_ms as number | null,
    client_cores: b.client_cores as number | null,
    client_mem_gb: b.client_mem_gb as number | null,
});

/** IP และเบราว์เซอร์ — Next ส่งต่อคำขอพร้อม x-forwarded-for */
export const requestOrigin = (request: Request, server?: { requestIP?: (r: Request) => { address?: string } | null } | null) => ({
    ip: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || server?.requestIP?.(request)?.address || null,
    user_agent: request.headers.get('user-agent'),
});
