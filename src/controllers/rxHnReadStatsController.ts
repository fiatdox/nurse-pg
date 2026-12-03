import type { Context } from 'elysia';
import { nurse } from '../db';
import { isAdmin } from './systemSettingsController';
import { ocrQueueDepth } from './rxHnReaderController';
import { memInfo, recentCpuPct, serverSpec } from '../utils/serverLoad';

/**
 * สรุปสถิติการอ่าน HN (rx_hn_read_log) — ตอบว่า "อ่านไม่ติด" เกิดตอน server หนัก หรือเกิดกับบางเครื่อง
 *
 * - by_cpu / by_queue: อัตราสำเร็จแยกตาม CPU ตอนคำขอมาถึง / เวลาที่ต้องรอคิว OCR ถ้าช่วงหนักสำเร็จน้อยกว่าชัดเจน = server เป็นต้นเหตุ
 * - devices: อัตราสำเร็จและเวลาเตรียมภาพแยกรายเครื่อง ถ้าล้มเฉพาะบางเครื่อง = ฝั่ง client
 * เฉพาะผู้ดูแลระบบ เพราะมีชื่อผู้ใช้และ IP
 */

const OK = `outcome IN ('auto', 'multi')`;

export const getHnReadStats = async ({ query, set, user }: Context & { user: unknown }) => {
    if (!(await isAdmin(user))) {
        set.status = 403;
        return { success: false, message: 'เฉพาะผู้ดูแลระบบ' };
    }
    const d = Number((query as { days?: string } | undefined)?.days);
    const days = [1, 7, 30].includes(d) ? d : 7;
    const live = {
        ...serverSpec(), ...memInfo(), cpu_now: recentCpuPct(), queue_now: ocrQueueDepth(),
    };
    try {
        const data = await queryHnReadStats(nurse, days);
        return { success: true, ready: true, days, live, data };
    } catch (error) {
        if ((error as { code?: string })?.code === '42P01') {
            return { success: true, ready: false, days, live, message: 'ยังไม่ได้สร้างตาราง rx_hn_read_log (sql/2026-12-02_rx_hn_read_log.sql)' };
        }
        console.error('HN read stats error:', error);
        set.status = 500;
        return { success: false, message: 'Internal Server Error' };
    }
};

/** คิวรีสรุปทั้งหมด แยกออกมาให้ทดสอบใน transaction ได้ */
export const queryHnReadStats = async (db: typeof nurse, days: number) => {
    const nurse = db;
    const since = new Date(Date.now() - days * 86400000);
    const ok = nurse.unsafe(OK);
    /* แถวที่ server อ่านเอง (ไม่ใช่ client รายงานว่าส่งไม่ถึง) — ใช้ดูผลของภาระ server */
    const srv = nurse`client_stage IS NULL`;

    const [summary] = await nurse`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE ${ok})::int AS ok,
               count(*) FILTER (WHERE outcome = 'client_error')::int AS client_error,
               count(*) FILTER (WHERE outcome IN ('ocr_failed', 'timeout', 'unavailable'))::int AS ocr_failed,
               count(*) FILTER (WHERE timed_out)::int AS timed_out,
               count(*) FILTER (WHERE outcome IN ('no_match', 'no_digits', 'other_ward'))::int AS not_found,
               round(avg(total_ms))::int AS avg_ms,
               (percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms))::int AS p95_ms,
               round(avg(queue_wait_ms))::int AS avg_wait_ms,
               max(queue_depth)::int AS max_queue,
               round(avg(cpu_before))::int AS avg_cpu,
               max(cpu_before)::int AS max_cpu,
               round(avg(client_prep_ms))::int AS avg_prep_ms,
               (percentile_cont(0.95) WITHIN GROUP (ORDER BY client_prep_ms))::int AS p95_prep_ms
        FROM rx_hn_read_log WHERE at >= ${since}
    `;

    const band = (col: string, cuts: [number, string][], last: string) => {
        const c = nurse.unsafe(col);
        const cases = cuts.map(([lim, label]) => `WHEN ${col} < ${lim} THEN '${label}'`).join(' ');
        return nurse`
            SELECT ${nurse.unsafe(`CASE WHEN ${col} IS NULL THEN 'unknown' ${cases} ELSE '${last}' END`)} AS band,
                   count(*)::int AS total,
                   count(*) FILTER (WHERE ${ok})::int AS ok,
                   count(*) FILTER (WHERE timed_out)::int AS timed_out,
                   count(*) FILTER (WHERE outcome IN ('ocr_failed', 'timeout'))::int AS ocr_failed,
                   round(avg(total_ms))::int AS avg_ms,
                   round(avg(queue_wait_ms))::int AS avg_wait_ms,
                   round(avg(${c}))::int AS avg_value
            FROM rx_hn_read_log WHERE at >= ${since} AND ${srv}
            GROUP BY 1
        `;
    };
    /* ค่าคงที่ทั้งหมดในสองบรรทัดนี้มาจากโค้ด ไม่มีค่าจากผู้ใช้ */
    const byCpu = await band('cpu_before', [[50, 'low'], [80, 'mid']], 'high');
    /* แยกตามเวลาที่รอคิวจริง ไม่ใช่จำนวนงานตอนมาถึง — คำขอที่มาพร้อมกันเห็นคิว 0 ทั้งคู่ แต่ตัวหลังต้องรอจริง */
    const byQueue = await band('queue_wait_ms', [[1000, 'none'], [5000, 'some']], 'long');

    const timeline = await nurse`
        SELECT date_trunc(${days === 1 ? 'hour' : 'day'}, at) AS bucket,
               count(*)::int AS total,
               count(*) FILTER (WHERE ${ok})::int AS ok,
               count(*) FILTER (WHERE outcome = 'client_error')::int AS client_error,
               count(*) FILTER (WHERE timed_out)::int AS timed_out,
               round(avg(cpu_before))::int AS avg_cpu,
               max(cpu_before)::int AS max_cpu,
               max(queue_depth)::int AS max_queue,
               round(avg(total_ms))::int AS avg_ms
        FROM rx_hn_read_log WHERE at >= ${since}
        GROUP BY 1 ORDER BY 1
    `;

    const devices = await nurse`
        SELECT COALESCE(device_id, 'ip:' || COALESCE(ip, '?')) AS device,
               count(*)::int AS total,
               count(*) FILTER (WHERE ${ok})::int AS ok,
               count(*) FILTER (WHERE outcome = 'client_error')::int AS client_error,
               count(*) FILTER (WHERE timed_out)::int AS timed_out,
               round(avg(client_prep_ms))::int AS avg_prep_ms,
               max(client_prep_ms)::int AS max_prep_ms,
               round(avg(total_ms))::int AS avg_ms,
               max(client_cores)::int AS cores,
               max(client_mem_gb)::float AS mem_gb,
               (array_agg(ip ORDER BY at DESC))[1] AS ip,
               (array_agg(user_agent ORDER BY at DESC))[1] AS user_agent,
               (array_agg(username ORDER BY at DESC))[1] AS username,
               (array_agg(ward ORDER BY at DESC))[1] AS ward,
               max(at) AS last_at
        FROM rx_hn_read_log WHERE at >= ${since}
        GROUP BY 1
        ORDER BY (count(*) - count(*) FILTER (WHERE ${ok}))::float / count(*) DESC, count(*) DESC
        LIMIT 100
    `;

    const problems = await nurse`
        SELECT at, username, ward, ip, device_id, outcome, client_stage, client_error,
               engine, region, queue_depth, queue_wait_ms, roi_ms, full_ms, total_ms,
               cpu_before, cpu_during, proc_cpu_during, mem_free_mb, client_prep_ms, client_cores, candidates
        FROM rx_hn_read_log WHERE at >= ${since} AND NOT (${ok})
        ORDER BY at DESC LIMIT 100
    `;

    return { summary, by_cpu: byCpu, by_queue: byQueue, timeline, devices, problems };
};
