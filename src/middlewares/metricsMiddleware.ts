import { Elysia } from 'elysia';
import { recordRequest } from '../utils/serverLoad';

/**
 * นับจำนวนคำขอ / สถานะ / เวลาตอบ ของทุกคำขอ ให้หน้า Monitor backend
 * เก็บแค่ตัวเลขรวม ไม่เก็บ path ผู้ใช้ หรือเนื้อหา
 */
const started = new WeakMap<Request, number>();

export const metricsMiddleware = (app: Elysia) =>
    app
        .onRequest(({ request }) => {
            started.set(request, performance.now());
        })
        .onAfterResponse({ as: 'global' }, ({ request, set }) => {
            const t = started.get(request);
            if (t === undefined) return;
            started.delete(request);
            const status = typeof set.status === 'number' ? set.status : Number(set.status) || 200;
            recordRequest(performance.now() - t, status);
        });
