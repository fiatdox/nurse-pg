# ติดตั้ง backend (nurse-pg) ด้วย PM2

คู่มือติดตั้งและอัปเดต backend ระบบสารสนเทศทางการพยาบาลบนเครื่องจริง
frontend มีคู่มือแยกอยู่ที่ `INSTALL.md` ใน repo `nurse`

ตัวอย่างในคู่มือนี้ใช้ `/path/to/nurse-pg` ให้เปลี่ยนเป็น path จริงบนเครื่อง

## สิ่งที่ต้องมีบนเครื่อง

- Bun
- PM2 (`npm install -g pm2`)
- ไฟล์ `.env` ในโฟลเดอร์ `nurse-pg` ซึ่งมีค่าเชื่อมฐานข้อมูล, JWT และ MOPH Alert
  - ไฟล์นี้ไม่อยู่ใน git ต้องวางเองบนเครื่อง
  - ห้าม commit ไฟล์นี้

## ติดตั้งครั้งแรก

### 0. ดูของเดิมใน PM2

```bash
pm2 list
```

ดูว่าตัวเก่าชื่ออะไร ถ้าไม่ใช่ `nurse-pg` ให้ใช้ชื่อที่เห็นในขั้นที่ 1 แทน

### 1. ลบตัวเก่าออกจาก PM2

```bash
pm2 delete nurse-pg
```

ถ้าขึ้นว่าไม่พบชื่อนี้ แปลว่าไม่มีตัวเก่า ข้ามไปขั้นต่อไปได้

### 2. เข้าโฟลเดอร์และดึงโค้ดล่าสุด

```bash
cd /path/to/nurse-pg
git pull
```

### 3. ติดตั้ง package

```bash
bun install
```

ใช้ `bun` เท่านั้น ห้ามใช้ `npm`, `pnpm` หรือ `yarn` ใน repo นี้ เพราะจะสร้าง lockfile ซ้อนกับ `bun.lock`

### 4. Build

ไม่ต้อง build เพราะ Bun รันไฟล์ TypeScript ได้โดยตรง

### 5. เปิดด้วย PM2

```bash
pm2 start ecosystem.config.cjs
```

### 6. ตรวจสถานะ

```bash
pm2 list
```

`nurse-pg` ต้องขึ้นสถานะ `online` ถ้าไม่ขึ้น ให้ดู log:

```bash
pm2 logs nurse-pg --lines 50
```

### 7. บันทึกรายการ

```bash
pm2 save
```

ต้องบันทึกไว้ ไม่อย่างนั้นรีบูตเครื่องแล้ว PM2 จะไม่เปิด `nurse-pg` ให้

### 8. ให้ PM2 เริ่มเองตอนเปิดเครื่อง (ครั้งแรกบนเครื่องนี้เท่านั้น)

```bash
pm2 startup
```

คำสั่งนี้จะพิมพ์อีกคำสั่งหนึ่งที่ขึ้นต้นด้วย `sudo` ออกมา ให้ copy คำสั่งนั้นไปรัน แล้วสั่งต่อ:

```bash
pm2 save
```

## อัปเดตโค้ดครั้งต่อไป

ไม่ต้อง `pm2 delete` แล้ว ใช้แค่นี้:

```bash
cd /path/to/nurse-pg
git pull
bun install
pm2 reload nurse-pg
pm2 save
```

ถ้าแก้ `.env` ให้ใช้ `pm2 restart nurse-pg` แทน `reload` เพื่อให้ backend อ่าน `.env` ใหม่แน่นอน

## เปิดแจ้งเตือน NEWS2 (LINE หมอพร้อม)

การแจ้งเตือนนี้ปิดไว้เป็นค่าเริ่มต้น จะเปิดได้ต้องทำ 2 ขั้น

1. เพิ่มบรรทัดนี้ใน `.env`

   ```
   NEWS2_ALERT_TRANSPORT=mophprompt
   ```

2. restart backend

   ```bash
   pm2 restart nurse-pg
   ```

ผู้รับคือรายชื่อในหน้า "ตั้งค่าหอผู้ป่วยปฏิบัติงาน" ของแต่ละหอ คนที่ยังไม่ได้ผูก LINE หมอพร้อมจะไม่ได้รับแจ้งเตือน

## เปิดแจ้งเตือน NSTE-CARE (กลุ่ม LINE ผ่าน MOPH Notify)

ปิดไว้เป็นค่าเริ่มต้น ระบบเช็กผล Troponin ใน HIS ทุก 1 นาที แล้วส่งเมื่อผลที่ยืนยันแล้วสูงกว่าเกณฑ์

1. รัน `sql/2026-12-26_nste_alerts.sql` ในฐาน nurse (ตารางกันส่งซ้ำ)
2. ตั้งใน `.env`: `MOPH_NOTIFY_BASE_URL` `NSTE_CARE_CLIENT_ID` `NSTE_CARE_SECRET_ID` และ

   ```
   NSTE_ALERT_TRANSPORT=mophnotify
   NSTE_ALERT_APP_URL=http://ที่อยู่หน้าเว็บ
   ```

3. `pm2 restart nurse-pg` แล้วดู log ต้องขึ้นว่า `NSTE_ALERT | JOB | เปิดใช้งาน (mophnotify)` และหลังจากนั้นมีแถว `NSTE_ALERT` ทุก 1 นาที

เครื่อง dev ให้ใช้ `console` หรือ `off` เท่านั้น ไม่งั้นข้อความจะเข้ากลุ่มจริง

## ตัวเลือก OCR เพิ่มเติม (หน้า "ตั้งค่า OCR อ่าน HN")

### PaddleOCR (PP-OCRv6 small + หมุนภาพ)

ไฟล์โมเดลมากับ git แล้ว (`assets/paddleocr/PP-OCRv6_small_*`) หลัง `git pull` + `pm2 reload nurse-pg` เลือกในหน้าตั้งค่าได้เลย

### PaddleOCR (PP-OCRv6 medium + หมุนภาพ) — ต้องดาวน์โหลดโมเดลเพิ่ม

แม่นกว่า small แต่ช้ากว่าและกินหน่วยความจำมากกว่า ไฟล์โมเดลรวม ≈ 139 MB จึง**ไม่เก็บใน git**
(ใช้พจนานุกรม `ppocrv6_dict.txt` ตัวเดียวกับ small ซึ่งมากับ git แล้ว)

```bash
cd /path/to/nurse-pg/assets/paddleocr
B=https://huggingface.co/snowfluke/ppu-paddle-ocr-models/resolve/main
curl -fL -o PP-OCRv6_medium_det.ort $B/detection/ort/PP-OCRv6_medium_det.ort
curl -fL -o PP-OCRv6_medium_rec.ort $B/recognition/ort/PP-OCRv6_medium_rec.ort
sha256sum PP-OCRv6_medium_*.ort
```

ค่า sha256 ที่ต้องได้:

```text
b3fad30d6dde47fd015d92a10f6cddf5969d910c6460d2f9b82de59e97931738  PP-OCRv6_medium_det.ort
14bf37252c87d2359764466c751d17787a28c9c5cbd5d64059a6f49b9dbd4ab4  PP-OCRv6_medium_rec.ort
```

เครื่องที่ออกอินเทอร์เน็ตไม่ได้: ดาวน์โหลดบนเครื่องอื่นแล้วคัดลอกสองไฟล์นี้มาวางใน `assets/paddleocr/`
ไม่ต้องรีสตาร์ต หน้าตั้งค่า OCR จะเลือก medium ได้เอง (ถ้ายังไม่มีไฟล์ ตัวเลือกนี้กดไม่ได้)
อ่านพังระหว่างใช้งาน ระบบถอยไปใช้ Tesseract เอง พยาบาลยังอ่าน HN ได้

## ค่าที่ตั้งไว้ใน ecosystem.config.cjs

| ค่า | ตั้งไว้ | เหตุผล |
|---|---|---|
| ชื่อใน PM2 | `nurse-pg` | |
| คำสั่งที่รัน | `bun src/index.ts` | |
| พอร์ต | 4001 | เปลี่ยนได้ด้วย `PORT` ใน `.env` |
| จำนวน process | 1 (fork) | Bun ใช้ cluster mode ไม่ได้ และ WebSocket ของจอห้องผ่าตัดต้องอยู่ใน process เดียว |
| รีสตาร์ตเมื่อใช้หน่วยความจำเกิน | 2G | ปรับตาม RAM ของเครื่อง |
| log | `logs/pm2-out.log`, `logs/pm2-error.log` | |

ถ้า PM2 หา `bun` ไม่เจอ ให้แก้ `interpreter` ใน `ecosystem.config.cjs` เป็น path เต็ม เช่น `/home/<user>/.bun/bin/bun`

## คำสั่ง PM2 ที่ใช้บ่อย

| คำสั่ง | ใช้ทำอะไร |
|---|---|
| `pm2 list` | ดูสถานะทุกตัว |
| `pm2 logs nurse-pg` | ดู log แบบสด (ออกด้วย Ctrl+C) |
| `pm2 reload nurse-pg` | โหลดโค้ดใหม่ |
| `pm2 restart nurse-pg` | เริ่มใหม่ทั้งหมด (ใช้หลังแก้ `.env`) |
| `pm2 stop nurse-pg` | หยุดชั่วคราว |
| `pm2 delete nurse-pg` | ลบออกจาก PM2 |
| `pm2 save` | บันทึกรายการปัจจุบันไว้ใช้หลังรีบูต |
