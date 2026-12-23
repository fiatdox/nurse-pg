/**
 * PM2 — backend ระบบสารสนเทศทางการพยาบาล (Elysia บน Bun)
 *
 *   pm2 start ecosystem.config.cjs          เริ่ม
 *   pm2 reload nurse-pg                     โหลดโค้ดใหม่หลัง git pull
 *   pm2 logs nurse-pg                       ดู log
 *   pm2 save && pm2 startup                 ให้เริ่มเองหลังรีบูตเครื่อง
 *
 * ค่าลับทั้งหมด (ฐานข้อมูล JWT MOPH Alert ฯลฯ) อยู่ใน .env — Bun อ่านจากโฟลเดอร์ cwd เอง
 * ห้ามย้ายค่าพวกนั้นมาใส่ในไฟล์นี้ เพราะไฟล์นี้เข้า git
 *
 * ต้องเป็น fork 1 ตัวเท่านั้น (ห้าม cluster / instances > 1)
 *   - Bun ไม่รองรับ cluster mode ของ PM2
 *   - WebSocket ของจอห้องผ่าตัด (/ws/or) และตัวนับในหน่วยความจำ ต้องอยู่ใน process เดียว
 */
module.exports = {
  apps: [
    {
      name: 'nurse-pg',
      cwd: __dirname,
      script: 'src/index.ts',
      /* ต้องมี bun ใน PATH ของผู้ใช้ที่รัน PM2 — ถ้าไม่มี ใส่ path เต็ม เช่น /home/<user>/.bun/bin/bun */
      interpreter: 'bun',
      exec_mode: 'fork',
      instances: 1,

      env: {
        NODE_ENV: 'production',
      },

      autorestart: true,
      /* ล่มซ้ำ ๆ ตอนเริ่ม (เช่น ต่อฐานข้อมูลไม่ได้) ให้เว้นระยะห่างขึ้นเรื่อย ๆ ไม่วนรีสตาร์ตถี่ */
      exp_backoff_restart_delay: 200,
      max_restarts: 30,
      min_uptime: '20s',
      /* OCR ใบสั่งยา (onnxruntime / tesseract) กินหน่วยความจำ — เกินนี้รีสตาร์ตกันเครื่องค้าง ปรับตาม RAM จริง */
      max_memory_restart: '2G',
      /* ให้เวลางานเบื้องหลัง (เช่น ส่งแจ้งเตือน NEWS2) จบก่อนถูกปิด */
      kill_timeout: 10000,

      /* โค้ดเปลี่ยนให้ pm2 reload เอง ไม่ใช้ watch — watch จะรีสตาร์ตทุกครั้งที่มีไฟล์อัปโหลดเข้ามา */
      watch: false,

      /* logs/ ไม่เข้า git อยู่แล้ว (**\/*.log) */
      out_file: 'logs/pm2-out.log',
      error_file: 'logs/pm2-error.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      time: false,
    },
  ],
};
