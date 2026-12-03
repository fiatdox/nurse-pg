import os from 'os';
import { nurse } from '../db';

/**
 * ภาระของเครื่อง server และทรัพยากรที่ backend ตัวนี้ใช้
 *
 * - ค่าล่าสุด ใช้ติดไปกับสถิติการอ่าน HN (rx_hn_read_log)
 * - เก็บทุก 5 วินาทีในหน่วยความจำ 1 ชั่วโมงล่าสุด (หน้า Monitor backend ดูสด)
 * - รวมเป็นแถวละ 1 นาทีลงตาราง server_metrics (ดูย้อนหลัง) ยังไม่ได้สร้างตาราง = เก็บแค่ในหน่วยความจำ
 *
 * os.loadavg() ใช้ไม่ได้บน Windows (คืน 0 เสมอ) จึงคำนวณจากเวลาของ CPU ทุกคอร์เอง
 */

interface Snap { idle: number; total: number; proc: number; t: number }

export const loadSnap = (): Snap => {
    let idle = 0, total = 0;
    for (const c of os.cpus()) {
        const x = c.times;
        idle += x.idle;
        total += x.user + x.nice + x.sys + x.idle + x.irq;
    }
    const u = process.cpuUsage();
    return { idle, total, proc: (u.user + u.system) / 1000, t: performance.now() };
};

const clampPct = (v: number) => Math.max(0, Math.min(100, Math.round(v)));

/** CPU ทั้งเครื่อง และ CPU ของ backend ตัวนี้ (% ของทั้งเครื่อง) ระหว่างสองจุด */
export const loadBetween = (a: Snap, b: Snap): { cpu: number | null; proc: number | null } => {
    const dTotal = b.total - a.total;
    const dWall = b.t - a.t;
    const cores = os.cpus().length || 1;
    return {
        cpu: dTotal > 0 ? clampPct(100 * (1 - (b.idle - a.idle) / dTotal)) : null,
        proc: dWall > 0 ? clampPct((100 * (b.proc - a.proc)) / (dWall * cores)) : null,
    };
};

export const memInfo = () => ({
    free_mb: Math.round(os.freemem() / 1048576),
    rss_mb: Math.round(process.memoryUsage().rss / 1048576),
});

export const serverSpec = () => {
    const cpus = os.cpus();
    return {
        cpu_model: cpus[0]?.model?.trim() ?? '',
        cores: cpus.length,
        mem_total_mb: Math.round(os.totalmem() / 1048576),
    };
};

/* ---------- ตัวสะสมค่าระหว่างรอบ 5 วินาที ---------- */

/** หนึ่งจุดทุก 5 วินาที */
export interface MetricPoint {
    t: number;                 // epoch ms ตอนวัด
    cpu: number | null;        // CPU ทั้งเครื่อง %
    proc: number | null;       // CPU ของ backend (% ของทั้งเครื่อง)
    rss_mb: number;
    heap_mb: number;
    free_mb: number;
    lag_ms: number;            // event loop ค้างนานสุดในรอบ
    req: number;
    req_4xx: number;
    req_5xx: number;
    req_ms_sum: number;
    req_ms_max: number;
    ocr_jobs: number;
    ocr_busy_ms: number;
    ocr_queue_max: number;
}

const SAMPLE_MS = 5000;
const KEEP_POINTS = 720; // 1 ชั่วโมง

let slot = { req: 0, req_4xx: 0, req_5xx: 0, req_ms_sum: 0, req_ms_max: 0, lag_ms: 0, ocr_jobs: 0, ocr_busy_ms: 0, ocr_queue_max: 0 };
/** เวลาตอบของทุกคำขอในนาทีนี้ ใช้หา p95 รายนาที */
let minuteDurations: number[] = [];

/** เรียกจาก metricsMiddleware ทุกคำขอ */
export const recordRequest = (ms: number, status: number) => {
    slot.req++;
    if (status >= 500) slot.req_5xx++;
    else if (status >= 400) slot.req_4xx++;
    slot.req_ms_sum += ms;
    if (ms > slot.req_ms_max) slot.req_ms_max = ms;
    if (minuteDurations.length < 50000) minuteDurations.push(ms);
};

/** เรียกจากตัวอ่าน HN: งาน OCR หนึ่งงานจบ */
export const recordOcrJob = (busyMs: number) => {
    slot.ocr_jobs++;
    slot.ocr_busy_ms += busyMs;
};
/** เรียกจากตัวอ่าน HN ทุกครั้งที่คิวเปลี่ยน */
export const recordOcrQueue = (depth: number) => {
    if (depth > slot.ocr_queue_max) slot.ocr_queue_max = depth;
};

/* event loop lag: ตั้งเวลาไว้ทุก 200 ms ถ้ามาช้ากว่านั้นแปลว่า backend ติดงานอยู่ ตอบคำขออื่นไม่ได้ */
const LAG_TICK = 200;
let lagLast = performance.now();
const lagTimer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lagLast - LAG_TICK);
    if (lag > slot.lag_ms) slot.lag_ms = lag;
    lagLast = now;
}, LAG_TICK);
(lagTimer as { unref?: () => void }).unref?.();

/* ---------- รอบ 5 วินาที ---------- */

const points: MetricPoint[] = [];
let prev = loadSnap();
let recentCpu: number | null = null;
let minuteKey = Math.floor(Date.now() / 60000);
let minutePoints: MetricPoint[] = [];

const timer = setInterval(() => {
    const now = loadSnap();
    const load = loadBetween(prev, now);
    prev = now;
    recentCpu = load.cpu;
    const mu = process.memoryUsage();
    const p: MetricPoint = {
        t: Date.now(),
        cpu: load.cpu, proc: load.proc,
        rss_mb: Math.round(mu.rss / 1048576),
        heap_mb: Math.round(mu.heapUsed / 1048576),
        free_mb: Math.round(os.freemem() / 1048576),
        lag_ms: Math.round(slot.lag_ms),
        req: slot.req, req_4xx: slot.req_4xx, req_5xx: slot.req_5xx,
        req_ms_sum: Math.round(slot.req_ms_sum), req_ms_max: Math.round(slot.req_ms_max),
        ocr_jobs: slot.ocr_jobs, ocr_busy_ms: Math.round(slot.ocr_busy_ms), ocr_queue_max: slot.ocr_queue_max,
    };
    slot = { req: 0, req_4xx: 0, req_5xx: 0, req_ms_sum: 0, req_ms_max: 0, lag_ms: 0, ocr_jobs: 0, ocr_busy_ms: 0, ocr_queue_max: 0 };
    points.push(p);
    if (points.length > KEEP_POINTS) points.splice(0, points.length - KEEP_POINTS);

    /* ขึ้นนาทีใหม่ = รวมจุดของนาทีที่แล้วเป็นแถวเดียวลงฐานข้อมูล */
    const key = Math.floor(p.t / 60000);
    if (key !== minuteKey) {
        const done = minutePoints;
        const durations = minuteDurations;
        const at = new Date(minuteKey * 60000);
        minutePoints = [];
        minuteDurations = [];
        minuteKey = key;
        if (done.length) flushMinute(at, done, durations);
    }
    minutePoints.push(p);
}, SAMPLE_MS);
(timer as { unref?: () => void }).unref?.();

/** CPU ทั้งเครื่อง (%) ช่วง ~5 วินาทีล่าสุด ว่าง = ยังไม่ครบรอบแรกหลังเปิด server */
export const recentCpuPct = () => recentCpu;

/** จุดทุก 5 วินาที ย้อนหลังไม่เกิน 1 ชั่วโมง (หายเมื่อ restart) */
export const recentPoints = (sinceMs: number) => points.filter(p => p.t >= sinceMs);

export const HOST = os.hostname().slice(0, 64) || 'server';

let warnedMissing = false;

const avg = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x !== null);
    return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
};
const max = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x !== null);
    return v.length ? Math.max(...v) : null;
};

const flushMinute = (at: Date, ps: MetricPoint[], durations: number[]) => {
    const reqCount = ps.reduce((a, p) => a + p.req, 0);
    const sorted = durations.slice().sort((a, b) => a - b);
    const p95 = sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]) : null;
    nurse`
        INSERT INTO server_metrics ${nurse({
            host: HOST,
            at,
            samples: ps.length,
            cpu_avg: avg(ps.map(p => p.cpu)),
            cpu_max: max(ps.map(p => p.cpu)),
            proc_avg: avg(ps.map(p => p.proc)),
            proc_max: max(ps.map(p => p.proc)),
            rss_mb: max(ps.map(p => p.rss_mb)),
            heap_mb: max(ps.map(p => p.heap_mb)),
            mem_free_mb: Math.min(...ps.map(p => p.free_mb)),
            loop_lag_ms: max(ps.map(p => p.lag_ms)),
            req_count: reqCount,
            req_4xx: ps.reduce((a, p) => a + p.req_4xx, 0),
            req_5xx: ps.reduce((a, p) => a + p.req_5xx, 0),
            req_avg_ms: reqCount ? Math.round(ps.reduce((a, p) => a + p.req_ms_sum, 0) / reqCount) : null,
            req_p95_ms: p95,
            req_max_ms: reqCount ? max(ps.map(p => p.req_ms_max)) : null,
            ocr_jobs: ps.reduce((a, p) => a + p.ocr_jobs, 0),
            ocr_busy_ms: Math.min(60000, ps.reduce((a, p) => a + p.ocr_busy_ms, 0)),
            ocr_queue_max: Math.max(0, ...ps.map(p => p.ocr_queue_max)),
        })}
        ON CONFLICT (host, at) DO NOTHING
    `.catch((err: { code?: string }) => {
        if (err?.code === '42P01') {
            if (!warnedMissing) {
                warnedMissing = true;
                console.warn('server_metrics ยังไม่ถูกสร้าง (รัน sql/2026-12-02_server_metrics.sql) — Monitor backend ดูได้แค่ 1 ชม.ล่าสุด');
            }
            return;
        }
        console.error('server_metrics insert error:', err);
    });
};
