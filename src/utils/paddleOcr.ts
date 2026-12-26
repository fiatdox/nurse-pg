import { join } from 'path';
import type { PaddleOcrService } from 'ppu-paddle-ocr';

/**
 * PaddleOCR ผ่าน onnxruntime-node — อ่าน HN จากภาพ มีสองขนาดให้แอดมินเลือก
 *  - tiny  (PP-OCRv6 tiny ≈ 6 MB)  เร็วสุด
 *  - small (PP-OCRv6 small ≈ 31 MB) แม่นกว่า และตอนอ่านทั้งหน้าลองหมุนภาพให้ (ใบที่สแกนกลับหัว/แนวนอน)
 *  - medium (PP-OCRv6 medium ≈ 139 MB) แม่นสุด ช้าสุด หมุนภาพเหมือน small · ไฟล์ใหญ่ ไม่เก็บใน git ดาวน์โหลดตอนติดตั้ง (INSTALL.md)
 *
 * โมเดลวางไว้ในเครื่องเหมือน tessdata เพราะเครือข่ายโรงพยาบาลออกอินเทอร์เน็ตไม่ได้
 * ถ้าปล่อยค่าเริ่มต้นของไลบรารี มันจะไปโหลดโมเดลจาก Hugging Face ตอนใช้ครั้งแรกแล้วค้าง
 *
 * import แบบ lazy: onnxruntime เป็นไบนารีขนาดใหญ่ ถ้าโหลดไม่ขึ้นบนเครื่องใดเครื่องหนึ่ง
 * ต้องกระทบแค่โหมดนี้ ไม่ใช่ทำให้ทั้งเซิร์ฟเวอร์สตาร์ตไม่ได้
 */
const MODEL_DIR = process.env.PADDLEOCR_DIR || join(process.cwd(), 'assets', 'paddleocr');

export type PaddleSize = 'tiny' | 'small' | 'medium';

const MODELS: Record<PaddleSize, { det: string; rec: string; dict: string }> = {
    tiny: { det: 'PP-OCRv6_tiny_det.ort', rec: 'PP-OCRv6_tiny_rec.ort', dict: 'ppocrv6_tiny_dict.txt' },
    small: { det: 'PP-OCRv6_small_det.ort', rec: 'PP-OCRv6_small_rec.ort', dict: 'ppocrv6_dict.txt' },
    medium: { det: 'PP-OCRv6_medium_det.ort', rec: 'PP-OCRv6_medium_rec.ort', dict: 'ppocrv6_dict.txt' },
};

/* โหลดเฉพาะขนาดที่ถูกใช้จริง สลับค่าตั้งแล้วตัวเก่ายังค้างในหน่วยความจำได้ (ไม่กี่สิบ MB) แต่ไม่ต้องรีสตาร์ต */
const services = new Map<PaddleSize, Promise<PaddleOcrService>>();

const getService = (size: PaddleSize): Promise<PaddleOcrService> => {
    let p = services.get(size);
    if (!p) {
        const m = MODELS[size];
        p = (async () => {
            const { PaddleOcrService } = await import('ppu-paddle-ocr');
            const service = new PaddleOcrService({
                model: {
                    detection: join(MODEL_DIR, m.det),
                    recognition: join(MODEL_DIR, m.rec),
                    charactersDictionary: join(MODEL_DIR, m.dict),
                },
            });
            await service.initialize();
            return service;
        })().catch(err => {
            // ล้างทิ้ง ไม่งั้นจะติด promise ที่ล้มไว้ตลอดอายุโปรเซส แก้ไฟล์โมเดลแล้วก็ยังใช้ไม่ได้
            services.delete(size);
            throw err;
        });
        services.set(size, p);
    }
    return p;
};

const toArrayBuffer = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/** อ่านข้อความทั้งภาพ คืนเป็นข้อความหลายบรรทัด การคัดเลข HN ทำที่ hnCandidatesFrom เหมือน tesseract */
export const paddleRecognize = async (image: Buffer, size: PaddleSize = 'tiny'): Promise<string> => {
    const service = await getService(size);
    /*
      noCache: ไลบรารีมีแคชผลลัพธ์ร่วมทุกตัว (ไม่แยก tiny/small) คีย์จากการสุ่มอ่านไบต์บางส่วน + ขนาดไฟล์
      ภาพสแกนคนละใบที่ขนาดเท่ากันอาจได้ผลของอีกใบ = HN ของผู้ป่วยอีกคน · ภาพใบสั่งยาไม่ซ้ำกันอยู่แล้ว แคชไม่ช่วยอะไร
    */
    const result = await service.recognize(toArrayBuffer(image), { noCache: true });
    return result.text;
};

/** หมุนภาพตามเข็มนาฬิกา 90 / 180 / 270 องศา คืนเป็น JPEG */
const rotateImage = async (image: Buffer, deg: 90 | 180 | 270): Promise<Buffer> => {
    const { createCanvas, loadImage } = await import('@napi-rs/canvas');
    const img = await loadImage(image);
    const swap = deg !== 180;
    const canvas = createCanvas(swap ? img.height : img.width, swap ? img.width : img.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((deg * Math.PI) / 180);
    ctx.drawImage(img, -img.width / 2, -img.height / 2);
    return canvas.encode('jpeg', 90);
};

/**
 * อ่านทั้งหน้าแบบลองหมุน — ใช้กับภาพเต็มหน้าเท่านั้น (แถบ HN ที่หน้าจอตัดมา ตัดโดยถือว่าใบตั้งตรง หมุนไปก็ไม่มีความหมาย)
 *
 * อ่านท่าปกติก่อน ถ้า isGood บอกว่าเจอเลขที่น่าเป็น HN แล้วจบเลย (ใบปกติไม่ช้าลง)
 * ไม่เจอค่อยลอง 180° (ป้อนกระดาษกลับหัว เจอบ่อยสุด) แล้ว 90° / 270° (สแกนแนวนอน)
 * ทุกท่าไม่เจอ คืนข้อความท่าปกติอย่างเดียว (ข้อความจากท่าที่หมุนผิดเป็นเลขมั่ว ๆ ไม่เอามาปนเป็นตัวเลือก HN)
 * runEach: ให้ผู้เรียกครอบแต่ละรอบเอง (คิว OCR + เวลาจำกัด) งานหนึ่งรอบจะได้ไม่กินคิวยาวเกินไป
 */
export const paddleRecognizeOriented = async (
    image: Buffer,
    size: Exclude<PaddleSize, 'tiny'>,
    isGood: (text: string) => boolean,
    runEach: <T>(task: () => Promise<T>) => Promise<T>,
): Promise<{ text: string; rotation: 0 | 90 | 180 | 270 }> => {
    const upright = await runEach(() => paddleRecognize(image, size));
    if (isGood(upright)) return { text: upright, rotation: 0 };
    for (const deg of [180, 90, 270] as const) {
        let text = '';
        try {
            const rotated = await rotateImage(image, deg);
            text = await runEach(() => paddleRecognize(rotated, size));
        } catch (error) {
            /* หมุนท่าหนึ่งพัง (ภาพแปลก) ไม่ใช่เหตุให้ทิ้งผลท่าปกติ */
            console.error(`PaddleOCR rotate ${deg} failed:`, error instanceof Error ? error.message.slice(0, 200) : error);
            continue;
        }
        if (isGood(text)) return { text, rotation: deg };
    }
    return { text: upright, rotation: 0 };
};

/** ไฟล์โมเดลของขนาดนี้อยู่ครบไหม (หน้าตั้งค่าใช้กันไม่ให้เลือกตัวที่ยังไม่ได้วางไฟล์) */
export const paddleModelsReady = async (size: PaddleSize): Promise<boolean> => {
    const m = MODELS[size];
    const checks = await Promise.all([m.det, m.rec, m.dict].map(f => Bun.file(join(MODEL_DIR, f)).exists()));
    return checks.every(Boolean);
};
