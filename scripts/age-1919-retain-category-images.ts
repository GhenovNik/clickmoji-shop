import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Prisma, PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import {
  probeImageUrl,
  SafeOperationalError,
  safeErrorTag,
} from '../src/lib/services/catalog-image-http';
import {
  normalizeCatalogName,
  parseReplacementAuthorization,
  type ManifestBatch,
} from '../src/lib/services/emoji-batch-import';
import {
  canonicalStoredImageKey,
  isClaimableStoredFileKey,
  namedStoredFileKeys,
} from '../src/lib/services/stored-image-references';

const MANIFEST = 'docs/emoji-batches/age-1919/manifest.json';
const TAG = 'age-1919-retained';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function stop(message: string): never {
  throw new SafeOperationalError('AGE_1919_RETENTION', message);
}

async function readOldImage(name: string, url: string) {
  const digest = createHash('sha256');
  const result = await probeImageUrl(url, {
    requireHttps: true,
    fetchImpl: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method !== 'GET' || response.status !== 200 || !response.body) return response;
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            digest.update(chunk);
            controller.enqueue(chunk);
          },
        })
      );
      return new Response(body, { status: response.status, headers: response.headers });
    },
  });
  if (!result.ok)
    stop(
      `${name}: прежняя картинка не подтверждена (${result.kind}, HTTP ${result.status ?? 'UNKNOWN'})`
    );
  return { status: result.status, contentType: result.contentType, sha256: digest.digest('hex') };
}

export async function main() {
  const [mode, authPath, receiptPath, ...extra] = process.argv.slice(2);
  if ((mode !== 'pin' && mode !== 'verify') || !authPath || !receiptPath || extra.length) {
    stop(
      'Использование: age-1919-retain-category-images.ts pin|verify <replace-auth.json> <receipt.json>'
    );
  }

  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as ManifestBatch[];
  const targets = manifest.flatMap(({ cells }) =>
    cells.filter(({ action }) => action === 'replace')
  );
  const authText = readFileSync(authPath, 'utf8');
  const auth = parseReplacementAuthorization(JSON.parse(authText), manifest, manifest);
  const existingReceipt =
    mode === 'verify' || existsSync(receiptPath) ? readFileSync(receiptPath, 'utf8') : null;
  const manifestNames = targets.map(({ name }) => name);
  const pins = targets.map(({ name, nameEn }) => {
    const { expectedImageUrl, expectedIsCustom } = auth.get(normalizeCatalogName(name))!;
    const key = canonicalStoredImageKey(expectedImageUrl);
    if (!key || !isClaimableStoredFileKey(key))
      stop(`${name}: нужен канонический ключ UploadThing`);
    // Keep the original request URL (including its query) with a distinct library identity.
    const imageUrl = `${expectedImageUrl.split('#', 1)[0]}#${TAG}`;
    return { name, nameEn, key, expectedImageUrl, expectedIsCustom, imageUrl };
  });
  if (pins.length !== 5 || new Set(pins.map(({ key }) => key)).size !== 5) {
    stop('Ожидаются 5 замен и 5 разных прежних ключей');
  }

  const db = new PrismaClient({ adapter: createPrismaPgAdapter() });
  try {
    async function readCategories(client: Prisma.TransactionClient, lock: boolean) {
      const rows = await client.$queryRaw<
        Array<{
          id: string;
          name: string;
          nameEn: string;
          imageUrl: string | null;
          isCustom: boolean;
        }>
      >`
        SELECT id, name, "nameEn", "imageUrl", "isCustom"
        FROM categories WHERE name IN (${Prisma.join(manifestNames)})
        ORDER BY id ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}
      `;
      return pins.map((pin) => {
        const row = rows.find(({ name }) => name === pin.name);
        if (!row || row.nameEn !== pin.nameEn)
          stop(`${pin.name}: строка категории не совпала с манифестом`);
        const matchesOld = row.imageUrl === pin.expectedImageUrl;
        if (
          mode === 'pin'
            ? !matchesOld || row.isCustom !== pin.expectedIsCustom
            : matchesOld || !row.imageUrl || !row.isCustom
        ) {
          stop(`${pin.name}: неожиданное состояние категории для ${mode}`);
        }
        return row.id;
      });
    }

    const categoryIds = await readCategories(db, false);
    const downloads = await Promise.all(
      pins.map(({ name, expectedImageUrl }) => readOldImage(name, expectedImageUrl))
    );
    const receipt = await db.$transaction(async (tx) => {
      const ids = await readCategories(tx, mode === 'pin');
      if (ids.some((id, index) => id !== categoryIds[index])) stop('Изменились ID категорий');
      const rows = pins.map(({ name, nameEn, imageUrl }, index) => ({
        name,
        nameEn,
        imageUrl,
        source: 'upload',
        tags: [TAG],
        sourceRef: `${TAG}:${ids[index]}`,
      }));
      if (mode === 'pin') {
        await tx.emojiLibraryItem.createMany({ data: rows, skipDuplicates: true });
      }
      const keys = pins.map(({ key }) => key);
      const unavailable = await tx.storedImageFile.count({
        where: { key: { in: keys }, state: { not: 'active' } },
      });
      const named = await namedStoredFileKeys(tx, keys);
      const references = await tx.$queryRaw<
        Array<{ id: string; sourceRef: string; url: string; key: string }>
      >`
        SELECT l.id, l."sourceRef", s.url, stored_image_canonical_key(s.url) AS key
        FROM emoji_library_items l
        JOIN stored_image_reference_sources() s
          ON s.source_table = 'emoji_library_items' AND s.row_id = l.id AND s.column_name = 'imageUrl'
        WHERE l."sourceRef" IN (${Prisma.join(rows.map(({ sourceRef }) => sourceRef))})
          AND l.source = 'upload' AND ${TAG} = ANY(l.tags)
      `;
      const evidence = rows.map(({ name, sourceRef, imageUrl }, index) => {
        const key = keys[index];
        const ref = references.find(
          (item) => item.sourceRef === sourceRef && item.url === imageUrl && item.key === key
        );
        if (unavailable || !named.has(key) || !ref)
          stop(`${name}: нет подтверждённой независимой ссылки библиотеки`);
        return { name, categoryId: ids[index], libraryId: ref.id, sourceRef, ...downloads[index] };
      });
      const proof =
        JSON.stringify({ authSha256: sha256(authText), retained: evidence }, null, 2) + '\n';
      if (existingReceipt !== null && existingReceipt !== proof) {
        stop('Расходятся исходная квитанция, источники ссылок или содержимое прежних URL');
      }
      return proof;
    });

    if (existingReceipt === null) writeFileSync(receiptPath, receipt, { flag: 'wx', mode: 0o600 });
    console.log(`AGE-1919 ${mode}: 5/5 прежних URL читаются, 5/5 независимых ссылок подтверждены`);
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1]?.endsWith('age-1919-retain-category-images.ts')) main().catch((error: unknown) => {
  const reason = error instanceof SafeOperationalError ? error.message : safeErrorTag(error);
  console.error(`AGE-1919: остановка у куратора (${reason})`);
  process.exitCode = 1;
});
