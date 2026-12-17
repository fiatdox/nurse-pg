# nurse-pg — Backend ระบบสารสนเทศทางการพยาบาล (PYHOS x SAPA⁷)

API ของระบบ เขียนด้วย [Elysia](https://elysiajs.com) บน [Bun](https://bun.sh) (TypeScript, `strict: true`)
Frontend อยู่อีก repo (Next.js, พอร์ต 4022) และเรียก API นี้ผ่าน `NEXT_PUBLIC_API_URL`

## ฐานข้อมูลที่เชื่อมต่อ

| ชื่อ | ชนิด | ใช้ทำอะไร |
|---|---|---|
| HIS | MariaDB (`mysql2`) | ข้อมูลผู้ป่วยจากระบบโรงพยาบาล — **อ่านอย่างเดียว** |
| CoreKon | PostgreSQL | บัญชีผู้ใช้และการยืนยันตัวตน |
| Nurse PG | PostgreSQL | ข้อมูลของระบบพยาบาลทั้งหมด |

## ติดตั้งและเริ่มใช้งาน

โปรเจกต์นี้ใช้ **bun** และ `bun.lock` เท่านั้น ห้ามใช้ `npm`, `pnpm` หรือ `yarn` เพราะจะสร้าง lockfile แยกออกมา

1. ติดตั้งแพ็กเกจ:

   ```bash
   bun install --frozen-lockfile
   ```

2. คัดลอก `.env.example` เป็น `.env` แล้วกรอกค่า (`.env` ไม่อยู่ใน git ห้าม commit):

   ```bash
   cp .env.example .env
   ```

   - `HIS_*`, `CORE_KON_*`, `NURSE_PG_*` — การเชื่อมต่อฐานข้อมูลทั้งสาม
   - `JWT_SECRET` — กุญแจเซ็น token
   - `CORS_ORIGINS` — origin ของ frontend ที่อนุญาต
   - `VENDOR_PII_KEY` — กุญแจเข้ารหัสข้อมูลบัญชีบริษัทผู้รับจ้าง **ทำหายแล้วต้องรีเซ็ตทุกบัญชี**
   - `PORT` — ไม่ตั้ง = 4001
   - ตัวแปรอื่น (LM Studio, OCR, OTP, ใบสั่งยา) มีคำอธิบายอยู่ใน `.env.example`

3. รัน development server (รีโหลดเมื่อแก้ไฟล์):

   ```bash
   bun run dev
   ```

   API อยู่ที่ http://localhost:4001

## การเปลี่ยนแปลงฐานข้อมูล

ไฟล์ migration อยู่ใน [sql/](sql/) ตั้งชื่อตามวันที่ (`YYYY-MM-DD_ชื่อ.sql`) ไม่มีตัวรันอัตโนมัติ ต้องรันเองตามลำดับวันที่กับฐาน Nurse PG

- อย่าใส่ข้อมูลทดสอบลงตารางจริง
- การแก้ schema ของ CoreKon ต้องได้รับอนุมัติก่อน
- ห้ามเขียนลงฐาน HIS

## โครงสร้าง

```
src/          โค้ด API (entry: src/index.ts)
sql/          ไฟล์ migration
scripts/      สคริปต์ครั้งเดียว (seed / backfill) รันด้วย bun run scripts/<ไฟล์>.ts
assets/       ไฟล์ประกอบ
uploads/      ไฟล์ที่ผู้ใช้อัปโหลด (ไม่อยู่ใน git)
logs/         log (ไม่อยู่ใน git)
```

## เพิ่มหรืออัปเดตแพ็กเกจ

- ใช้ `bun add <package>` แล้ว commit `bun.lock` ที่เปลี่ยนด้วย
- เลือกเวอร์ชันที่ออกมาแล้วอย่างน้อย 2 สัปดาห์
