import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { OcrUnavailableError, type OcrRecognizer } from './emoji-acceptance';

const execFileAsync = promisify(execFile);

export const VISION_OCR_SCRIPT = resolve('scripts/emoji-acceptance/vision-ocr.swift');

export type PictureLayout = { boxes: number[][]; faces: number };

export type VisionOcrOptions = {
  // The swift interpreter; a missing binary is the "Swift is absent" case and fails closed.
  swiftBin?: string;
  script?: string;
  // Folder for the PNG inputs of one run; the review folder keeps them as evidence.
  workDir: string;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  layout?: { language: 'es' | 'en'; pictures: Map<string, PictureLayout> };
};

const CHUNK = 60;

async function runSwift(options: VisionOcrOptions, files: string[]): Promise<unknown> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      options.swiftBin ?? 'swift',
      [
        options.script ?? VISION_OCR_SCRIPT,
        ...(options.layout ? [options.layout.language === 'es' ? '--es' : '--en-layout'] : []),
        ...files,
      ],
      { timeout: options.timeoutMs ?? 900_000, maxBuffer: 64 * 1024 * 1024 }
    ));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new OcrUnavailableError('swift не найден: OCR не запущен');
    }
    throw new Error(`OCR завершился ошибкой (${code ?? 'exit'}); детали скрыты`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error('OCR вернул не JSON');
  }
}

// Apple Vision OCR through the local swift interpreter. Offline: nothing is installed or downloaded.
// Throws OcrUnavailableError when the tool cannot run, and a plain Error on any other failure.
export function visionOcrRecognizer(options: VisionOcrOptions): OcrRecognizer {
  return async (items) => {
    const platform = options.platform ?? process.platform;
    if (platform !== 'darwin') {
      throw new OcrUnavailableError(
        `Apple Vision доступен только на macOS (платформа ${platform})`
      );
    }
    const result = new Map<string, string[]>();
    if (items.length === 0) return result;

    mkdirSync(options.workDir, { recursive: true });
    // One swift launch costs about a minute, so the pictures go in chunks, not one per picture.
    for (let start = 0; start < items.length; start += CHUNK) {
      const chunk = items.slice(start, start + CHUNK);
      const files = chunk.map((item, index) => {
        const file = join(options.workDir, `ocr-${String(start + index + 1).padStart(4, '0')}.png`);
        writeFileSync(file, item.png);
        return file;
      });
      const parsed = await runSwift(options, files);
      if (!Array.isArray(parsed) || parsed.length !== chunk.length) {
        throw new Error('OCR вернул неполный ответ');
      }
      parsed.forEach((entry, index) => {
        const texts = (entry as { texts?: unknown }).texts;
        if (!Array.isArray(texts) || !texts.every((text) => typeof text === 'string')) {
          throw new Error('OCR вернул неверную структуру');
        }
        const ref = chunk[index].ref;
        if (options.layout) {
          const { boxes, faces } = entry as PictureLayout;
          if (
            entry.file !== files[index] ||
            !Number.isSafeInteger(faces) ||
            faces < 0 ||
            !Array.isArray(boxes) ||
            boxes.length !== texts.length ||
            boxes.some(
              (box) => !Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)
            )
          )
            throw new Error(`Incomplete Vision layout: ${ref}`);
          options.layout.pictures.set(ref, { boxes, faces });
        }
        result.set(ref, texts as string[]);
      });
    }
    return result;
  };
}
