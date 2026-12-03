import type { Context } from 'elysia';
import { nurse } from '../db';
import { isAdmin } from './systemSettingsController';
import { ocrQueueDepth } from './rxHnReaderController';
import { HOST, memInfo, recentCpuPct, recentPoints, serverSpec } from '../utils/serverLoad';

/**
 * ทรัพยากรที่ backend ใช้ตามช่วงเวลา — หน้า Monitor backend (เฉพาะผู้ดูแลระบบ)
 *
 * 1 ชม. = จุดทุก 5 วินาทีจากหน่วยความจำ (ไม่ต้องมีตาราง แต่หายเมื่อ restart)
 * ช่วงอื่น = รวมจากตาราง server_metrics (แถวละ 1 นาที) เป็นช่องตามความยาวช่วง ให้ได้ราว 300 จุด
 */

const RANGES: Record<string, { ms: number; bucketSec: number }> = {
    '1h': { ms: 3600_000, bucketSec: 5 },
    '6h': { ms: 6 * 3600_000, bucketSec: 60 },
    '24h': { ms: 24 * 3600_000, bucketSec: 300 },
    '7d': { ms: 7 * 86400_000, bucketSec: 1800 },
    '30d': { ms: 30 * 86400_000, bucketSec: 7200 },
};

export interface MetricBucket {
    t: number; samples: number;
    cpu_avg: number | null; cpu_max: number | null; proc_avg: number | null; proc_max: number | null;
    rss_mb: number | null; heap_mb: number | null; free_mb: number | null; lag_ms: number | null;
    req: number; req_4xx: number; req_5xx: number; req_avg_ms: number | null; req_p95_ms: number | null; req_max_ms: number | null;
    ocr_jobs: number; ocr_busy_pct: number; ocr_queue_max: number;
}

/** คิวรีช่วงยาวจากตาราง แยกออกมาให้ทดสอบใน transaction ได้ */
export const queryServerMetrics = async (db: typeof nurse, host: string, since: Date, bucketSec: number): Promise<MetricBucket[]> => {
    const rows = await db`
        SELECT (floor(extract(epoch FROM at) / ${bucketSec}) * ${bucketSec})::bigint AS b,
               sum(samples)::int AS samples,
               round(avg(cpu_avg))::int AS cpu_avg, max(cpu_max)::int AS cpu_max,
               round(avg(proc_avg))::int AS proc_avg, max(proc_max)::int AS proc_max,
               max(rss_mb)::int AS rss_mb, max(heap_mb)::int AS heap_mb, min(mem_free_mb)::int AS free_mb,
               max(loop_lag_ms)::int AS lag_ms,
               sum(req_count)::int AS req, sum(req_4xx)::int AS req_4xx, sum(req_5xx)::int AS req_5xx,
               (sum(req_avg_ms::bigint * req_count) / NULLIF(sum(req_count), 0))::int AS req_avg_ms,
               max(req_p95_ms)::int AS req_p95_ms, max(req_max_ms)::int AS req_max_ms,
               sum(ocr_jobs)::int AS ocr_jobs, sum(ocr_busy_ms)::bigint AS ocr_busy_ms, max(ocr_queue_max)::int AS ocr_queue_max
        FROM server_metrics
        WHERE host = ${host} AND at >= ${since}
        GROUP BY 1 ORDER BY 1
    `;
    return rows.map(r => ({
        t: Number(r.b) * 1000,
        samples: r.samples,
        cpu_avg: r.cpu_avg, cpu_max: r.cpu_max, proc_avg: r.proc_avg, proc_max: r.proc_max,
        rss_mb: r.rss_mb, heap_mb: r.heap_mb, free_mb: r.free_mb, lag_ms: r.lag_ms,
        req: r.req, req_4xx: r.req_4xx, req_5xx: r.req_5xx,
        req_avg_ms: r.req_avg_ms, req_p95_ms: r.req_p95_ms, req_max_ms: r.req_max_ms,
        ocr_jobs: r.ocr_jobs,
        /* หารด้วยเวลาที่วัดได้จริง (รอบละ 5 วินาที) ไม่ใช่ความยาวช่อง — ช่องหัว/ท้ายช่วงหรือตอน server ปิดไปมีข้อมูลไม่เต็มช่อง */
        ocr_busy_pct: r.samples ? Math.min(100, Math.round((100 * Number(r.ocr_busy_ms)) / (r.samples * 5000))) : 0,
        ocr_queue_max: r.ocr_queue_max,
    }));
};

export const getServerMetrics = async ({ query, set, user }: Context & { user: unknown }) => {
    if (!(await isAdmin(user))) {
        set.status = 403;
        return { success: false, message: 'เฉพาะผู้ดูแลระบบ' };
    }
    const key = String((query as { range?: string } | undefined)?.range ?? '1h');
    const range = RANGES[key] ?? RANGES['1h'];
    const since = Date.now() - range.ms;
    const mu = process.memoryUsage();
    const live = {
        host: HOST,
        ...serverSpec(),
        ...memInfo(),
        heap_mb: Math.round(mu.heapUsed / 1048576),
        cpu_now: recentCpuPct(),
        ocr_queue_now: ocrQueueDepth(),
        uptime_sec: Math.round(process.uptime()),
        runtime: `Bun ${Bun.version}`,
    };

    /* ตารางมีหรือยัง — ช่วง 1 ชม. ไม่ต้องใช้ แต่หน้าจอต้องบอกได้ว่าดูย้อนหลังได้หรือไม่ */
    let historyReady = true;
    let points: MetricBucket[] = [];
    if (range.bucketSec === 5) {
        points = recentPoints(since).map(p => ({
            t: p.t, samples: 1,
            cpu_avg: p.cpu, cpu_max: p.cpu, proc_avg: p.proc, proc_max: p.proc,
            rss_mb: p.rss_mb, heap_mb: p.heap_mb, free_mb: p.free_mb, lag_ms: p.lag_ms,
            req: p.req, req_4xx: p.req_4xx, req_5xx: p.req_5xx,
            req_avg_ms: p.req ? Math.round(p.req_ms_sum / p.req) : null, req_p95_ms: null, req_max_ms: p.req ? p.req_ms_max : null,
            ocr_jobs: p.ocr_jobs, ocr_busy_pct: Math.min(100, Math.round(p.ocr_busy_ms / 50)), ocr_queue_max: p.ocr_queue_max,
        }));
        try { await nurse`SELECT 1 FROM server_metrics LIMIT 1`; } catch { historyReady = false; }
    } else {
        try {
            points = await queryServerMetrics(nurse, HOST, new Date(since), range.bucketSec);
        } catch (error) {
            if ((error as { code?: string })?.code !== '42P01') {
                console.error('Server metrics error:', error);
                set.status = 500;
                return { success: false, message: 'Internal Server Error' };
            }
            historyReady = false;
        }
    }

    return {
        success: true,
        range: key in RANGES ? key : '1h',
        bucket_sec: range.bucketSec,
        from: since, to: Date.now(),
        history_ready: historyReady,
        live,
        points,
    };
};
