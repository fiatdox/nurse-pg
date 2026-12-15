/**
 * ระบบจองห้องผ่าตัด — กติกาตรวจการจอง (ใช้ตอนบันทึก ฝั่งหน้าจอมีสำเนาไว้แสดงผลทันที)
 *
 * ทุกการจองต้องผ่านทั้งหมดนี้ที่เซิร์ฟเวอร์ ไม่พึ่งปุ่มที่หน้าจอปิดไว้:
 *  1. ห้องเปิดใช้งาน และช่วงเวลาไม่ชนการจองอื่นในห้องเดียวกัน
 *  2. อุปกรณ์ประจำห้องครบตามประเภทเคส
 *  3. อุปกรณ์ใช้ร่วมยังเหลือในช่วงนั้น (นับเวลาพัก/ฆ่าเชื้อหลังเคสด้วย)
 *  4. บุคลากรที่เลือกอยู่ในเวร ไม่ลา ไม่ติดเคสอื่น และจำนวนแต่ละตำแหน่งครบตามประเภทเคส
 *  5. ไม่ทับบล็อกของแผนก/แพทย์อื่นที่ยังไม่ถึงวันปล่อยคืน
 */

export const DAY_START = 360;   // 06:00
export const DAY_END = 1320;    // 22:00
export const STEP = 30;

export const ROLES = ['surg', 'anes', 'scrub', 'circ', 'anrn', 'aide'] as const;
export type Role = typeof ROLES[number];
export const ROLE_NAME: Record<Role, string> = {
    surg: 'ศัลยแพทย์', anes: 'วิสัญญีแพทย์', scrub: 'พยาบาลส่งเครื่องมือ (Scrub)',
    circ: 'พยาบาลช่วยรอบนอก (Circulating)', anrn: 'วิสัญญีพยาบาล', aide: 'ผู้ช่วย/พนักงานเปล',
};
export const ANES_TYPES = ['ga', 'reg', 'mac', 'none'] as const;
export type AnesType = typeof ANES_TYPES[number];

export interface Equipment { id: number; name: string; shared: boolean; qty: number; turn_min: number }
export interface Room { id: number; name: string; floor: string | null; status: string; equipment_ids: number[] }
export interface CaseType { id: number; name: string; anes_default: AnesType; required_equipment_ids: number[]; staff_req: Partial<Record<Role, number>> }
export interface Staff { id: number; name: string; role: Role; shift_start: number; shift_end: number; leave: string[] }
export interface Block { id: number; room_id: number; weekday: number; start_min: number; end_min: number; owner_name: string; case_type_ids: number[]; surgeon_ids: number[]; release_days: number; valid_from: string | null; valid_to: string | null; released: string[] }
export interface Booking { id: number; room_id: number; op_date: string; start_min: number; end_min: number; case_type_id: number; staff_ids: number[] }

/** จำนวนคนตามชนิดการระงับความรู้สึก: ไม่ใช้วิสัญญี = ไม่ต้องมีวิสัญญีแพทย์/พยาบาล · GA = ต้องมีอย่างน้อยอย่างละ 1 */
export const effectiveReq = (c: CaseType, anes: AnesType): Partial<Record<Role, number>> => {
    const r = { ...(c.staff_req ?? {}) };
    if (anes === 'none') { r.anes = 0; r.anrn = 0; }
    else if (anes === 'ga') { r.anes = Math.max(1, r.anes ?? 0); r.anrn = Math.max(1, r.anrn ?? 0); }
    return r;
};

/* ---------- บล็อกห้อง ---------- */
export const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const weekdayOf = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay();
/** วันนี้ตามเวลาไทย */
export const todayTH = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
/** วันแรกที่บล็อกเปิดให้ทุกคนจอง */
export const releaseFrom = (b: Block, date: string) => addDays(date, -b.release_days);
export const blocksOn = (blocks: Block[], roomId: number, date: string) =>
    blocks.filter(b => b.room_id === roomId && b.weekday === weekdayOf(date) && (!b.valid_from || b.valid_from <= date) && (!b.valid_to || b.valid_to >= date));
/** ยังกันไว้ให้เจ้าของอยู่ไหม */
export const blockHeld = (b: Block, date: string, today: string) => !b.released.includes(date) && today < releaseFrom(b, date);
/** การจองนี้เป็นของเจ้าของบล็อกไหม */
export const blockFits = (b: Block, caseTypeId: number, staffIds: number[]) => b.case_type_ids.includes(caseTypeId) || b.surgeon_ids.some(id => staffIds.includes(id));

const overlaps = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 && a1 > b0;

/** ใช้พร้อมกันสูงสุดในช่วง [s, e) ของอุปกรณ์ใช้ร่วม (นับเวลาพักต่อท้ายแต่ละเคส) */
export const sharedUsage = (eq: Equipment, cases: CaseType[], dayBookings: Booking[], s: number, e: number) => {
    const turn = eq.turn_min || 0;
    const iv = dayBookings
        .filter(b => cases.find(c => c.id === b.case_type_id)?.required_equipment_ids.includes(eq.id))
        .map(b => [b.start_min, b.end_min + turn] as const)
        .filter(([a, z]) => a < e + turn && z > s);
    const points = [s, ...iv.map(x => x[0]).filter(a => a > s && a < e + turn)];
    const used = Math.max(0, ...points.map(p => iv.filter(([a, z]) => a <= p && p < z).length));
    return { used, avail: eq.qty - used };
};

export interface Draft { room_id: number; op_date: string; start_min: number; end_min: number; case_type_id: number; anes_type: AnesType; staff_ids: number[] }

/** ข้อที่ไม่ผ่าน (ว่าง = จองได้) · dayBookings = การจองที่ยังไม่ยกเลิกของวันเดียวกัน ไม่รวมตัวที่กำลังแก้ */
export const checkBooking = (d: Draft, ctx: { rooms: Room[]; equipment: Equipment[]; cases: CaseType[]; staff: Staff[]; dayBookings: Booking[]; blocks?: Block[]; today?: string }): string[] => {
    const errs: string[] = [];
    const tm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const { start_min: s, end_min: e } = d;

    if (!(s >= DAY_START && e <= DAY_END && e > s && s % STEP === 0 && e % STEP === 0))
        errs.push(`ช่วงเวลาต้องอยู่ใน ${tm(DAY_START)}–${tm(DAY_END)} และลงตัวทีละ ${STEP} นาที`);

    const room = ctx.rooms.find(r => r.id === d.room_id);
    if (!room) return [...errs, 'ไม่พบห้องผ่าตัด'];
    if (room.status !== 'active') errs.push(`${room.name} ปิดปรับปรุงอยู่`);
    const clash = ctx.dayBookings.find(b => b.room_id === room.id && overlaps(s, e, b.start_min, b.end_min));
    if (clash) errs.push(`${room.name} มีการจองช่วง ${tm(clash.start_min)}–${tm(clash.end_min)} อยู่แล้ว`);

    const c = ctx.cases.find(x => x.id === d.case_type_id);
    if (!c) return [...errs, 'ไม่พบประเภทเคส'];

    const today = ctx.today ?? todayTH();
    for (const b of blocksOn(ctx.blocks ?? [], room.id, d.op_date)) {
        if (!overlaps(s, e, b.start_min, b.end_min) || !blockHeld(b, d.op_date, today) || blockFits(b, c.id, d.staff_ids)) continue;
        errs.push(`${tm(b.start_min)}–${tm(b.end_min)} เป็นบล็อกของ ${b.owner_name} (เปิดให้ทุกคนจองตั้งแต่ ${releaseFrom(b, d.op_date)})`);
    }

    const eqOf = (id: number) => ctx.equipment.find(x => x.id === id);
    const missFixed = c.required_equipment_ids.filter(id => { const q = eqOf(id); return q && !q.shared && !room.equipment_ids.includes(id); });
    if (missFixed.length) errs.push(`ห้องขาดอุปกรณ์: ${missFixed.map(id => eqOf(id)!.name).join(', ')}`);
    for (const id of c.required_equipment_ids) {
        const q = eqOf(id);
        if (!q?.shared) continue;
        const u = sharedUsage(q, ctx.cases, ctx.dayBookings, s, e);
        if (u.avail < 1) errs.push(`${q.name} ถูกใช้ครบ ${q.qty} เครื่องในช่วงนี้`);
    }

    const ids = [...new Set(d.staff_ids)];
    const chosen: Staff[] = [];
    for (const id of ids) {
        const sf = ctx.staff.find(x => x.id === id);
        if (!sf) { errs.push(`ไม่พบบุคลากรรหัส ${id}`); continue; }
        if (sf.leave.includes(d.op_date)) errs.push(`${sf.name} ลาในวันนี้`);
        else if (!(sf.shift_start <= s && sf.shift_end >= e)) errs.push(`${sf.name} อยู่นอกเวลาเวร (${tm(sf.shift_start)}–${tm(sf.shift_end)})`);
        const busy = ctx.dayBookings.find(b => b.staff_ids.includes(id) && overlaps(s, e, b.start_min, b.end_min));
        if (busy) errs.push(`${sf.name} ติดเคสอื่น ${tm(busy.start_min)}–${tm(busy.end_min)}`);
        chosen.push(sf);
    }
    const req = effectiveReq(c, d.anes_type);
    for (const role of ROLES) {
        const need = req[role] ?? 0;
        const have = chosen.filter(x => x.role === role).length;
        if (have < need) errs.push(`${ROLE_NAME[role]} ยังขาด ${need - have} คน`);
    }
    return errs;
};
