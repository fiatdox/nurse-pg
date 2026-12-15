import { Elysia, t } from 'elysia';
import { publishTopic, verifyStaffToken } from './realtime';
import { displayByKey } from './controllers/orDisplayController';

/**
 * สัญญาณทันทีของห้องผ่าตัด (จอทีวีหน้าห้อง · หน้าจอง)
 *
 * ใช้ WebSocket ของ Elysia แบบเดียวกับห้องยา (src/realtime.ts)
 * สัญญาณเป็นแค่ตัวสะกิด {type:'or:changed', date} — ผู้รับต้องไปดึง GET /api/v1/or/board ใหม่เอง
 * ข้อมูลผู้ป่วยจึงไม่วิ่งผ่านช่องนี้เลย
 *
 * ยืนยันตัวตนด้วยข้อความแรก: token ของเจ้าหน้าที่ หรือรหัสจอ (displayKey)
 */
const OR_TOPIC = 'or:board';
const AUTH_TIMEOUT_MS = 5000;

type WsLike = { id: string; close: () => void };
type State = { authed: boolean; displayId: number | null; timer: ReturnType<typeof setTimeout> | null; ws: WsLike };
const sockets = new Map<string, State>();

/** ยกเลิกรหัสจอแล้วตัดสายของจอนั้นทันที (จอจะต่อใหม่ไม่ได้เพราะรหัสใช้ไม่ได้แล้ว) */
export const closeDisplaySockets = (displayId: number) => {
    for (const s of sockets.values()) if (s.displayId === displayId) s.ws.close();
};

/** การจอง/เวลาเข้า-ออกห้อง/ตั้งค่าห้องเปลี่ยน — ห้ามโยน error ใส่คำขอที่บันทึกสำเร็จไปแล้ว */
export const emitOrChanged = (date?: string) => {
    try { publishTopic(OR_TOPIC, JSON.stringify({ type: 'or:changed', date: date ?? null })); }
    catch (e) { console.error('emitOrChanged failed:', e); }
};

export const orRealtimeRoutes = new Elysia()
    .ws('/ws/or', {
        body: t.Object({
            type: t.Union([t.Literal('auth'), t.Literal('ping')]),
            token: t.Optional(t.String()),
            displayKey: t.Optional(t.String()),
        }),
        open(ws) {
            const timer = setTimeout(() => { if (!sockets.get(ws.id)?.authed) ws.close(); }, AUTH_TIMEOUT_MS);
            sockets.set(ws.id, { authed: false, displayId: null, timer, ws });
        },
        async message(ws, data) {
            const st = sockets.get(ws.id);
            if (!st) { ws.close(); return; }
            if (data.type === 'auth') {
                let ok = false;
                if (data.displayKey) {
                    const d = await displayByKey(data.displayKey).catch(() => null);
                    if (d) { ok = true; st.displayId = d.id; }
                } else if (data.token) {
                    ok = !!(await verifyStaffToken(data.token));
                }
                if (!ok) { ws.send({ type: 'unauthorized' }); ws.close(); return; }
                if (st.timer) clearTimeout(st.timer);
                st.authed = true; st.timer = null;
                ws.subscribe(OR_TOPIC);
                ws.send({ type: 'ready' });
                return;
            }
            if (!st.authed) { ws.close(); return; }
            if (data.type === 'ping') ws.send({ type: 'pong' });
        },
        close(ws) {
            const st = sockets.get(ws.id);
            if (st?.timer) clearTimeout(st.timer);
            sockets.delete(ws.id);
        },
    });
