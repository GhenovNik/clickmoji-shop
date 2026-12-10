import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import {
  auditImageLocaleCells,
  ImageLocaleConflict,
  importImageLocaleCell,
  InvalidImageLocaleCell,
} from '../src/lib/services/image-locale-cells';

const USAGE = `DATABASE_URL=… npx tsx scripts/image-locale-cells.ts audit
DATABASE_URL=… npx tsx scripts/image-locale-cells.ts import <cell.json>

cell.json: {"sourceRef":"batch-123#1:es","groupKey":"batch-123#1","locale":"es","imageUrl":"…"}
Передайте адрес уже сохранённой картинки UploadThing. Команда не загружает файлы по сети.
audit: 0 — чисто, 1 — расхождения или неподтверждённые связи, 2 — проверка невозможна.
import: 0 — завершено, 1 — конфликт, 2 — ошибка чтения, ввода или записи.`;

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE);
    return 0;
  }
  const [mode, path] = args;
  if (
    !(mode === 'audit' && args.length === 1) &&
    !(mode === 'import' && args.length === 2 && path)
  ) {
    console.error(USAGE);
    return 2;
  }

  let input: unknown;
  if (path) {
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const limit = 16_384;
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > limit) throw new Error('Invalid cell file');
        const buffer = Buffer.alloc(limit + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > limit) throw new Error('Cell file exceeds limit');
        input = JSON.parse(buffer.toString('utf8', 0, bytesRead));
      } finally {
        await file.close();
      }
    } catch {
      console.error('Не удалось прочитать JSON ячейки');
      return 2;
    }
  }

  const db = new PrismaClient({ adapter: createPrismaPgAdapter() });
  try {
    if (mode === 'import') {
      const result = await importImageLocaleCell(db, input);
      console.log(JSON.stringify(result));
      return 0;
    }
    const report = await auditImageLocaleCells(db);
    console.log(JSON.stringify(report, null, 2));
    return report.findings.length || report.unconfirmed.length ? 1 : 0;
  } finally {
    await db.$disconnect();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof ImageLocaleConflict) {
      console.error(error.message);
      process.exitCode = 1;
    } else if (error instanceof InvalidImageLocaleCell) {
      console.error(error.message);
      process.exitCode = 2;
    } else {
      // Raw driver errors may contain connection details or catalogue values.
      const code =
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        /^P\d{4}$/.test(error.code)
          ? ` (${error.code})`
          : '';
      console.error(`Операция с языковой ячейкой не выполнена${code}`);
      process.exitCode = 2;
    }
  }
);
