import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import {
  isAllowedImageMime,
  SafeOperationalError,
} from '../../src/lib/services/catalog-image-http';
import {
  cellRef,
  normalizeCatalogName,
  ownsLibraryItem,
  parseReplacementAuthorization,
  type ManifestBatch,
} from '../../src/lib/services/emoji-batch-import';
import {
  canonicalStoredImageKey,
  isClaimableStoredFileKey,
  namedStoredFileKeys,
} from '../../src/lib/services/stored-image-references';

export const AGE1919_DIR = 'docs/emoji-batches/age-1919';
export const AGE1919_BATCHES = ['001', '002', '003'].map(
  (number) => `batch-age-1919-categories-${number}`
);
const TAG = 'age-1919-retained';
const SHA256 = /^[a-f0-9]{64}$/;

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function stopAge1919(message: string): never {
  throw new SafeOperationalError('AGE_1919_RETENTION', message);
}

function storageKey(url: string | null) {
  const key = url && canonicalStoredImageKey(url);
  return key && isClaimableStoredFileKey(key) ? key : null;
}

export function readAge1919Kit() {
  const sums = readFileSync(join(AGE1919_DIR, 'SHA256SUMS'));
  const hashes = new Map<string, string>();
  for (const line of sums.toString('utf8').trimEnd().split('\n')) {
    const entry = /^([a-f0-9]{64})  ([\w./-]+)$/.exec(line);
    if (!entry || hashes.has(entry[2])) stopAge1919('Некорректные контрольные суммы комплекта');
    hashes.set(entry[2], entry[1]);
  }
  function checkedFile(path: string) {
    const contents = readFileSync(join(AGE1919_DIR, path));
    if (sha256(contents) !== hashes.get(path)) stopAge1919(`Изменился файл комплекта: ${path}`);
    return contents;
  }
  checkedFile('preview.html');
  const batches = JSON.parse(checkedFile('manifest.json').toString('utf8')) as ManifestBatch[];
  if (batches.map(({ batch }) => batch).join() !== AGE1919_BATCHES.join()) {
    stopAge1919('Не совпадают три пачки комплекта');
  }
  const targets = batches.flatMap((batch) => {
    checkedFile(`${batch.batch}.png`);
    return batch.cells.map((cell) => {
      const file = `normalized/${batch.batch}-${cell.cell}.webp`;
      checkedFile(file);
      return {
        batch: batch.batch,
        cell,
        ref: cellRef(batch.batch, cell.cell),
        imageSha256: hashes.get(file)!,
      };
    });
  });
  if (
    targets.length !== 19 ||
    new Set(targets.map(({ ref }) => ref)).size !== 19 ||
    new Set(targets.map(({ cell }) => normalizeCatalogName(cell.name))).size !== 19 ||
    targets.some(
      ({ cell }) =>
        cell.target !== 'category' || (cell.action !== 'replace' && cell.action !== 'update-image')
    ) ||
    targets.filter(({ cell }) => cell.action === 'replace').length !== 5
  ) {
    stopAge1919('В комплекте ожидаются 19 уникальных категорий и 5 замен');
  }
  return { batches, targets, kitSha256: sha256(sums) };
}

export type Age1919Kit = ReturnType<typeof readAge1919Kit>;

export function readAge1919Context(kit: Age1919Kit, authPath: string) {
  const authText = readFileSync(authPath);
  const authorization = parseReplacementAuthorization(
    JSON.parse(authText.toString('utf8')),
    kit.batches,
    kit.batches
  );
  const targets = kit.targets.map((target) => {
    const { name, nameEn, action } = target.cell;
    if (action !== 'replace') return { ...target, pin: undefined };
    const expected = authorization.get(normalizeCatalogName(name))!;
    const key = storageKey(expected.expectedImageUrl);
    if (!key) stopAge1919(`${name}: нужен канонический ключ UploadThing`);
    return {
      ...target,
      pin: {
        ...expected,
        name,
        nameEn,
        key,
        imageUrl: `${expected.expectedImageUrl.split('#', 1)[0]}#${TAG}`,
      },
    };
  });
  const pins = targets.flatMap(({ pin }) => (pin ? [pin] : []));
  if (new Set(pins.map(({ key }) => key)).size !== 5) {
    stopAge1919('Ожидаются 5 разных прежних ключей');
  }

  const dsn = process.env.DATABASE_URL;
  if (!dsn) stopAge1919('Для сверки AGE-1919 требуется DATABASE_URL');
  let database: URL;
  try {
    database = new URL(dsn);
  } catch {
    stopAge1919('DATABASE_URL не определяет целевую базу');
  }
  return {
    targets,
    pins,
    authSha256: sha256(authText),
    kitSha256: kit.kitSha256,
    databaseSha256: sha256(database.host.toLowerCase() + database.pathname),
  };
}

export type Age1919Context = ReturnType<typeof readAge1919Context>;
type ProofContext = Pick<Age1919Context, 'authSha256' | 'kitSha256' | 'databaseSha256'>;

export function readAge1919Approval(path: string, context: ProofContext) {
  const bytes = readFileSync(path);
  const approval = JSON.parse(bytes.toString('utf8'));
  if (
    approval?.issue !== 'AGE-1919' ||
    approval.decision !== 'accepted' ||
    typeof approval.operatorDecision !== 'string' ||
    !approval.operatorDecision.trim() ||
    approval.kitSha256 !== context.kitSha256 ||
    approval.authSha256 !== context.authSha256
  ) {
    stopAge1919('Допуск оператора не подтверждает точный комплект и файл замен');
  }
  if (typeof approval.verifiedBackup !== 'string' || !approval.verifiedBackup.trim()) {
    stopAge1919('В допуске нет имени verified backup той же Production базы');
  }
  return sha256(bytes);
}

export type OldImageProof = { status: number; contentType: string; sha256: string };

export type RetentionReceipt = ProofContext & {
  approvalSha256: string;
  categoryIds: string[];
  retained: (OldImageProof & {
    name: string;
    categoryId: string;
    libraryId: string;
    sourceRef: string;
  })[];
};

export function readAge1919Receipt(path: string, context: Age1919Context, approvalSha256?: string) {
  const receipt = JSON.parse(readFileSync(path, 'utf8')) as RetentionReceipt;
  if (
    receipt?.authSha256 !== context.authSha256 ||
    receipt.kitSha256 !== context.kitSha256 ||
    receipt.databaseSha256 !== context.databaseSha256 ||
    typeof receipt.approvalSha256 !== 'string' ||
    !SHA256.test(receipt.approvalSha256) ||
    (approvalSha256 !== undefined && receipt.approvalSha256 !== approvalSha256) ||
    !Array.isArray(receipt.categoryIds) ||
    receipt.categoryIds.length !== 19 ||
    !receipt.categoryIds.every((id) => typeof id === 'string' && id.length > 0) ||
    new Set(receipt.categoryIds).size !== 19 ||
    !Array.isArray(receipt.retained) ||
    receipt.retained.length !== 5 ||
    !receipt.retained.every(
      (row) =>
        row?.status === 200 &&
        typeof row.contentType === 'string' &&
        isAllowedImageMime(row.contentType) &&
        typeof row.sha256 === 'string' &&
        SHA256.test(row.sha256)
    )
  ) {
    stopAge1919('Квитанция не совпадает с базой, допуском или комплектом');
  }
  return receipt;
}

type Db = Prisma.TransactionClient;

export async function readAge1919Categories(db: Db, context: Age1919Context, lock = false) {
  const names = context.targets.map(({ cell }) => cell.name);
  const locked = lock
    ? await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM categories
        WHERE name IN (${Prisma.join(names)}) ORDER BY id FOR UPDATE`
    : null;
  const categories = await db.category.findMany({
    select: { id: true, name: true, nameEn: true, imageUrl: true, isCustom: true },
  });
  return context.targets.map(({ cell }) => {
    const matches = categories.filter(
      ({ name }) => normalizeCatalogName(name) === normalizeCatalogName(cell.name)
    );
    const [row] = matches;
    if (
      matches.length !== 1 ||
      row.name !== cell.name ||
      row.nameEn !== cell.nameEn ||
      (locked && !locked.some(({ id }) => id === row.id))
    ) {
      stopAge1919(`${cell.name}: неоднозначная или отсутствующая привязка категории`);
    }
    return row;
  });
}

type Categories = Awaited<ReturnType<typeof readAge1919Categories>>;

export function checkCategoryIds(categories: Categories, ids: string[]) {
  if (categories.some(({ id }, index) => id !== ids[index])) {
    stopAge1919('ID категорий не совпадают с квитанцией');
  }
}

export function archiveRows(context: Age1919Context, categories: Categories) {
  const ids = new Map(categories.map(({ name, id }) => [name, id]));
  return context.pins.map(({ name, nameEn, imageUrl }) => ({
    name,
    nameEn,
    imageUrl,
    source: 'upload',
    tags: [TAG],
    sourceRef: `${TAG}:${ids.get(name)!}`,
  }));
}

export async function readArchiveEvidence(db: Db, context: Age1919Context, categories: Categories) {
  const archives = archiveRows(context, categories);
  const keys = context.pins.map(({ key }) => key);
  const refs = archives.map(({ sourceRef }) => sourceRef);
  // Keep the independent archive rows protected through the category updates.
  const locked = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM emoji_library_items
    WHERE "sourceRef" IN (${Prisma.join(refs)}) ORDER BY id FOR SHARE`;
  const unavailable = await db.storedImageFile.count({
    where: { key: { in: keys }, state: { not: 'active' } },
  });
  const named = await namedStoredFileKeys(db, keys);
  const references = await db.$queryRaw<
    Array<{ id: string; sourceRef: string; url: string; key: string }>
  >`
    SELECT l.id, l."sourceRef", s.url, stored_image_canonical_key(s.url) AS key
    FROM emoji_library_items l
    JOIN stored_image_reference_sources() s
      ON s.source_table = 'emoji_library_items' AND s.row_id = l.id AND s.column_name = 'imageUrl'
    WHERE l."sourceRef" IN (${Prisma.join(refs)})
      AND l.source = 'upload' AND ${TAG} = ANY(l.tags)
  `;
  return archives.map(({ name, sourceRef, imageUrl }, index) => {
    const key = keys[index];
    const ref = references.find(
      (item) => item.sourceRef === sourceRef && item.url === imageUrl && item.key === key
    );
    if (unavailable || !named.has(key) || !ref || !locked.some(({ id }) => id === ref.id)) {
      stopAge1919(`${name}: нет подтверждённой независимой ссылки библиотеки`);
    }
    return { name, sourceRef, libraryId: ref.id, categoryId: sourceRef.slice(TAG.length + 1) };
  });
}

export async function checkArchiveReceipt(
  db: Db,
  context: Age1919Context,
  categories: Categories,
  receipt: RetentionReceipt
) {
  const evidence = await readArchiveEvidence(db, context, categories);
  if (
    evidence.some(({ name, sourceRef, libraryId, categoryId }, i) => {
      const row = receipt.retained[i];
      return (
        row.name !== name ||
        row.sourceRef !== sourceRef ||
        row.libraryId !== libraryId ||
        row.categoryId !== categoryId
      );
    })
  ) {
    stopAge1919('Архивные строки расходятся с квитанцией');
  }
}

export function checkInitialCategories(context: Age1919Context, categories: Categories) {
  for (const [i, { pin, cell }] of context.targets.entries()) {
    const { imageUrl, isCustom } = categories[i];
    if (
      pin
        ? imageUrl !== pin.expectedImageUrl || isCustom !== pin.expectedIsCustom
        : imageUrl !== null || isCustom
    ) {
      stopAge1919(`${cell.name}: категория не в состоянии первой записи`);
    }
  }
}

export function readCellLibrary(db: Db, context: Age1919Context) {
  return db.emojiLibraryItem.findMany({
    where: { sourceRef: { in: context.targets.flatMap(({ ref }) => [ref, `${ref}:en`]) } },
    select: {
      sourceRef: true,
      groupKey: true,
      name: true,
      nameEn: true,
      tags: true,
      source: true,
      locale: true,
      imageUrl: true,
    },
  });
}

export async function checkAppliedCategories(
  db: Db,
  context: Age1919Context,
  categories: Categories
) {
  const library = await readCellLibrary(db, context);
  if (library.length !== 19) stopAge1919('Ожидаются ровно 19 привязок библиотеки');
  const keys = new Set(context.pins.map(({ key }) => key));
  for (const [i, { cell, ref }] of context.targets.entries()) {
    const row = categories[i];
    const item = library.find(({ sourceRef }) => sourceRef === ref);
    const key = storageKey(row.imageUrl);
    if (
      !row.isCustom ||
      !item ||
      item.imageUrl !== row.imageUrl ||
      !key ||
      keys.has(key) ||
      !ownsLibraryItem(item, cell) ||
      item.nameEn !== cell.nameEn ||
      item.source !== 'batch' ||
      item.groupKey !== ref ||
      item.locale !== null
    ) {
      stopAge1919(`${cell.name}: не подтверждена привязка к ${ref}`);
    }
    keys.add(key);
  }
}
