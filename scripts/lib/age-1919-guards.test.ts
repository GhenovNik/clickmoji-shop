// @vitest-environment node
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main as apply } from '../emoji-import';
import { main as retain } from '../age-1919-retain-category-images';
import { libraryTags, type ManifestBatch } from '../../src/lib/services/emoji-batch-import';

const { db, upload, probe } = vi.hoisted(() => ({
  db: {
    product: { findMany: vi.fn() },
    productVariant: { findMany: vi.fn() },
    category: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    emojiLibraryItem: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      createMany: vi.fn(),
    },
    storedImageFile: { count: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    $disconnect: vi.fn(),
  },
  upload: vi.fn(),
  probe: vi.fn(),
}));

vi.mock('@prisma/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@prisma/client')>()),
  PrismaClient: class {
    constructor() {
      return db;
    }
  },
}));
vi.mock('../../src/lib/prisma-adapter', () => ({ createPrismaPgAdapter: vi.fn() }));
vi.mock('../../src/lib/services/emoji-assets', () => ({ uploadNormalizedEmojiImage: upload }));
vi.mock('uploadthing/server', () => ({ UTApi: class {} }));
vi.mock('../../src/lib/services/emoji-batch-import', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/services/emoji-batch-import')>()),
  readBatchImages: async (batch: ManifestBatch) =>
    new Map(
      batch.cells.map(({ cell }) => [
        cell,
        {
          ru:
            `${batch.batch}#${cell}` === wrongImage
              ? Buffer.from('changed')
              : readFileSync(join(kit, 'normalized', `${batch.batch}-${cell}.webp`)),
        },
      ])
    ),
}));
vi.mock('../../src/lib/services/catalog-image-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/services/catalog-image-http')>()),
  probeImageUrl: probe,
}));

const kit = resolve('docs/emoji-batches/age-1919');
const manifest: ManifestBatch[] = JSON.parse(readFileSync(join(kit, 'manifest.json'), 'utf8'));
const batches = manifest.map(({ batch }) => batch);
const cells = manifest.flatMap(({ batch, cells: items }) =>
  items.map((cell) => ({ cell, ref: `${batch}#${cell.cell}` }))
);
const dsn = 'postgresql://fixture:fixture@127.0.0.1:1/fixture';
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const image = (key: string) => `https://utfs.io/f/${key}`;
const tag = 'age-1919-retained';
const oldArgv = process.argv;
let temp: string;
let authPath: string;
let approvalPath: string;
let receiptPath: string;
let rows: ReturnType<typeof categoryRows>;
let library: ReturnType<typeof appliedLibrary>;
let pins: ReturnType<typeof archiveRows>;
let archiveEvidence: typeof pins;
let wrongImage: string | undefined;

function categoryRows() {
  return cells.map(({ cell }, i) => ({
    id: `category-${i}`,
    name: cell.name,
    nameEn: cell.nameEn,
    emoji: '📦',
    imageUrl: cell.action === 'replace' ? image(`old-image-key-for-${i}`) : null,
    isCustom: cell.action === 'replace',
  }));
}

function appliedLibrary() {
  return cells.map(({ cell, ref }, i) => ({
    id: `library-${i}`,
    sourceRef: ref,
    groupKey: ref,
    name: cell.name,
    nameEn: cell.nameEn,
    tags: libraryTags(cell),
    source: 'batch',
    locale: null,
    imageUrl: image(`new-image-key-for-${i}`),
  }));
}

function archiveRows() {
  return rows
    .filter(({ imageUrl }) => imageUrl !== null)
    .map((row) => ({
      id: `archived-${row.id}`,
      sourceRef: `${tag}:${row.id}`,
      url: `${row.imageUrl}#${tag}`,
      key: row.imageUrl!.split('/').at(-1)!,
    }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('DATABASE_URL', dsn);
  vi.stubEnv('UPLOADTHING_TOKEN', 'test-fixture');
  temp = mkdtempSync(join(tmpdir(), 'age-1919-guards-'));
  authPath = join(temp, 'authorization.json');
  approvalPath = join(temp, 'approval.json');
  receiptPath = join(temp, 'retained.json');
  rows = categoryRows();
  library = [];
  pins = archiveRows();
  archiveEvidence = pins;
  wrongImage = undefined;
  const auth = JSON.stringify({
    replacements: rows
      .filter(({ imageUrl }) => imageUrl)
      .map(({ name, imageUrl, isCustom }) => ({
        category: name,
        expectedImageUrl: imageUrl,
        expectedIsCustom: isCustom,
      })),
  });
  const kitSha256 = sha256(readFileSync(join(kit, 'SHA256SUMS')));
  const approval = JSON.stringify({
    issue: 'AGE-1919',
    decision: 'accepted',
    operatorDecision: 'Synthetic decision fixture',
    verifiedBackup: 'fixture-verified-backup',
    kitSha256,
    authSha256: sha256(auth),
  });
  const retained = rows
    .filter(({ imageUrl }) => imageUrl)
    .map(({ name, id }, i) => ({
      name,
      categoryId: id,
      libraryId: pins[i].id,
      sourceRef: pins[i].sourceRef,
      status: 200,
      contentType: 'image/png',
      sha256: sha256(''),
    }));
  writeFileSync(authPath, auth);
  writeFileSync(approvalPath, approval);
  writeFileSync(
    receiptPath,
    JSON.stringify(
      {
        authSha256: sha256(auth),
        kitSha256,
        approvalSha256: sha256(approval),
        databaseSha256: sha256('127.0.0.1:1/fixture'),
        categoryIds: rows.map(({ id }) => id),
        retained,
      },
      null,
      2
    ) + '\n'
  );
  db.$transaction.mockImplementation(async (work) => work(db));
  db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const query = strings.join(' ');
    if (query.includes('stored_image_named_keys'))
      return archiveEvidence.map(({ key }) => ({ key }));
    if (query.includes('stored_image_reference_sources')) return archiveEvidence;
    if (query.includes('FOR SHARE')) return archiveEvidence;
    return rows;
  });
  db.category.findMany.mockImplementation(async () => rows);
  db.category.findUnique.mockImplementation(async ({ where }) =>
    rows.find(({ id }) => where.id === id)
  );
  db.category.updateMany.mockImplementation(async ({ where, data }) => {
    const row = rows.find(({ id }) => where.id === id);
    Object.assign(row!, data);
    return { count: 1 };
  });
  db.product.findMany.mockResolvedValue([]);
  db.productVariant.findMany.mockResolvedValue([]);
  db.emojiLibraryItem.findMany.mockImplementation(async () => library);
  db.emojiLibraryItem.findUnique.mockImplementation(
    async ({ where }) => library.find(({ sourceRef }) => sourceRef === where.sourceRef) ?? null
  );
  db.emojiLibraryItem.create.mockImplementation(async ({ data }) => {
    const row = { ...data, id: `stored-${data.sourceRef}` };
    library.push(row);
    return row;
  });
  db.storedImageFile.count.mockResolvedValue(0);
  upload.mockImplementation(async ({ productName }) => ({
    imageUrl: appliedLibrary().find(({ name }) => name === productName)?.imageUrl,
  }));
  probe.mockResolvedValue({ ok: true, status: 200, contentType: 'image/png' });
});

afterEach(() => {
  process.argv = oldArgv;
  vi.unstubAllEnvs();
  rmSync(temp, { recursive: true, force: true });
});

function runApply(selected: string[] | undefined = batches, proof = true, replay = false) {
  process.argv = [
    'node',
    'test',
    '--dir',
    kit,
    '--out',
    join(temp, 'out'),
    '--apply',
    ...(selected ? ['--batch', selected.join(',')] : []),
    '--replace-auth',
    authPath,
    ...(proof ? ['--age-1919-approval', approvalPath, '--age-1919-receipt', receiptPath] : []),
    ...(replay ? ['--age-1919-replay'] : []),
  ];
  return apply();
}

function installResult() {
  library = appliedLibrary();
  rows.forEach((row, i) => Object.assign(row, { isCustom: true, imageUrl: library[i].imageUrl }));
}

function runVerify() {
  process.argv = ['node', 'test', 'verify', authPath, receiptPath];
  return retain();
}

function runPin(approved = true) {
  process.argv = [
    'node',
    'test',
    'pin',
    authPath,
    receiptPath,
    ...(approved ? [approvalPath] : []),
  ];
  return retain();
}

function expectNoEffects() {
  expect(upload).not.toHaveBeenCalled();
  expect(db.emojiLibraryItem.create).not.toHaveBeenCalled();
  expect(db.emojiLibraryItem.createMany).not.toHaveBeenCalled();
  expect(db.category.updateMany).not.toHaveBeenCalled();
  expect(existsSync(join(temp, 'out'))).toBe(false);
}

it('requires operator approval before the import produces any effect', async () => {
  await expect(runApply(batches, false)).rejects.toThrow(/--age-1919-approval/);
  expectNoEffects();
});

it.each([
  ['implicit', null],
  ['partial', batches.slice(0, 2)],
  ['mixed', [...batches, 'queue-011']],
  ['duplicate', [...batches, batches[0]]],
] as const)('rejects %s selection before any effect', async (_label, selected) => {
  // Leave --batch out for the implicit case.
  const selection = selected ? [...selected] : undefined;
  if (!selected) {
    process.argv = ['node', 'test', '--dir', kit, '--out', join(temp, 'out'), '--apply'];
    await expect(apply()).rejects.toThrow(/явно.*три/);
  } else {
    await expect(runApply(selection)).rejects.toThrow(/явно.*три/);
  }
  expectNoEffects();
});

it('rejects a valid-looking receipt whose final archive row is absent from the target database', async () => {
  archiveEvidence = pins.slice(0, 4);
  await expect(runApply()).rejects.toThrow(/независимой ссылки/);
  expectNoEffects();
});

it('rejects an archive row visible only after the lock read', async () => {
  const read = db.$queryRaw.getMockImplementation()!;
  db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
    strings.join(' ').includes('FOR SHARE') ? archiveEvidence.slice(0, 4) : read(strings)
  );
  await expect(runApply()).rejects.toThrow(/независимой ссылки/);
  expectNoEffects();
});

it('rejects approval of a different preview', async () => {
  const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  writeFileSync(approvalPath, JSON.stringify({ ...approval, kitSha256: '0'.repeat(64) }));
  await expect(runApply()).rejects.toThrow(/комплект/);
  expectNoEffects();
});

it('rejects an operator file without a verified backup reference', async () => {
  const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  writeFileSync(approvalPath, JSON.stringify({ ...approval, verifiedBackup: '' }));
  await expect(runApply()).rejects.toThrow(/verified backup/);
  expectNoEffects();
});

it('rejects a receipt from a different database before opening the catalogue', async () => {
  vi.stubEnv('DATABASE_URL', 'postgresql://fixture:fixture@127.0.0.1:1/other-fixture');
  await expect(runApply()).rejects.toThrow(/квитанция.*базой/i);
  expect(db.$transaction).not.toHaveBeenCalled();
  expectNoEffects();
});

it('rejects a different normalized image in the last cell before any upload', async () => {
  wrongImage = cells.at(-1)!.ref;
  await expect(runApply()).rejects.toThrow(/картинка не совпадает/);
  expectNoEffects();
});

it('rejects a stale category identity and an already staged library cell before any upload', async () => {
  rows[0].id = 'different-category';
  await expect(runApply()).rejects.toThrow(/ID категорий/);
  rows[0].id = 'category-0';
  library = [appliedLibrary().at(-1)!];
  await expect(runApply()).rejects.toThrow(/первой записи/);
  expectNoEffects();
});

it('rejects a complete but unrequested replay', async () => {
  installResult();
  await expect(runApply()).rejects.toThrow(/первой записи/);
  expectNoEffects();
});

it.each(['arbitrary URL', 'wrong sourceRef', 'wrong owner', 'old key alias', 'only 18 cells'])(
  'verify rejects %s even though the historical URLs are retained',
  async (variant) => {
    installResult();
    const last = rows.length - 1;
    if (variant === 'arbitrary URL') rows[last].imageUrl = image('unrelated-image-key');
    if (variant === 'wrong sourceRef') library[last].sourceRef += ':other';
    if (variant === 'wrong owner') library[last].tags = ['wrong owner'];
    if (variant === 'old key alias') {
      rows[last].imageUrl = library[last].imageUrl = `${pins.at(-1)!.url.split('#')[0]}?same=key`;
    }
    if (variant === 'only 18 cells') Object.assign(rows[0], { imageUrl: null, isCustom: false });
    await expect(runVerify()).rejects.toThrow(/привязк/);
    expectNoEffects();
  }
);

it('applies the 19 approved cells with stubs and verifies the complete result', async () => {
  await runApply();
  expect(upload).toHaveBeenCalledTimes(19);
  expect(db.category.updateMany).toHaveBeenCalledTimes(19);
  await expect(runVerify()).resolves.toBeUndefined();
});

it('an explicitly requested replay checks all bindings and performs no upload or database write', async () => {
  installResult();
  await runApply(batches, true, true);
  expectNoEffects();
});

it('pin requires the operator file before HTTP or database effects', async () => {
  await expect(runPin(false)).rejects.toThrow(/approval.json/);
  expect(probe).not.toHaveBeenCalled();
  expect(db.$transaction).not.toHaveBeenCalled();
  expectNoEffects();
});

it('recovers a missing receipt after the archive transaction commits', async () => {
  receiptPath = join(temp, 'not-yet-created', 'retained.json');
  await expect(runPin()).rejects.toThrow(/ENOENT/);
  expect(db.emojiLibraryItem.createMany).toHaveBeenCalledTimes(1);
  expect(existsSync(receiptPath)).toBe(false);
  mkdirSync(join(temp, 'not-yet-created'));
  await expect(runPin()).resolves.toBeUndefined();
  expect(db.emojiLibraryItem.createMany).toHaveBeenLastCalledWith(
    expect.objectContaining({ skipDuplicates: true })
  );
  expect(JSON.parse(readFileSync(receiptPath, 'utf8')).retained).toHaveLength(5);
  expect(statSync(receiptPath).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(temp, 'not-yet-created'))).toEqual(['retained.json']);
  await expect(runPin()).resolves.toBeUndefined();
  expect(db.emojiLibraryItem.createMany).toHaveBeenCalledTimes(2);
});

it('does not overwrite a receipt published by a competing process', async () => {
  rmSync(receiptPath);
  db.$transaction.mockImplementationOnce(async (work) => {
    const result = await work(db);
    writeFileSync(receiptPath, 'competing evidence', { flag: 'wx' });
    return result;
  });
  await expect(runPin()).rejects.toThrow(/EEXIST/);
  expect(readFileSync(receiptPath, 'utf8')).toBe('competing evidence');
  expect(readdirSync(temp).some((entry) => entry.startsWith('.age-1919-receipt-'))).toBe(false);
});

it.each(['database', 'schema'] as const)(
  'rejects a wrong effective %s before fresh pin or apply can write',
  async (field) => {
    const read = db.$queryRaw.getMockImplementation()!;
    db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join(' ').includes('current_database')
        ? [{ database: 'fixture', schema: 'public', publicRelations: true, [field]: 'wrong' }]
        : read(strings)
    );
    const savedReceipt = readFileSync(receiptPath);
    rmSync(receiptPath);
    const pin = await runPin().then(() => 'success', (error: Error) => error.message);
    expect(existsSync(receiptPath), pin).toBe(false);
    expect(pin).toMatch(/фактическая БД или схема/);
    writeFileSync(receiptPath, savedReceipt);
    await expect(runApply()).rejects.toThrow(/фактическая БД или схема/);
    expectNoEffects();
  }
);

it('rejects a named backup of another database before fresh pin writes', async () => {
  const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  const backupDir = join(temp, 'backups');
  const metadata = join(backupDir, 'meta', `${approval.verifiedBackup}.json`);
  mkdirSync(join(backupDir, 'meta'), { recursive: true });
  writeFileSync(metadata, JSON.stringify({ databaseSha256: '0'.repeat(64) }));
  vi.stubEnv('AGE1919_BACKUP_DIR', backupDir);
  rmSync(receiptPath);
  const pin = await runPin().then(() => 'success', (error: Error) => error.message);
  expect(existsSync(receiptPath), pin).toBe(false);
  expect(pin).toMatch(/verified backup/);
  expectNoEffects();
});

it.each(['coordinated drift', 'unavailable'] as const)(
  'rejects %s of the last new object in standalone verify and replay',
  async (variant) => {
    installResult();
    const last = rows.length - 1;
    if (variant === 'coordinated drift') {
      rows[last].imageUrl = library[last].imageUrl = image('unrelated-image-key');
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    await expect(runVerify()).rejects.toThrow(/новая картинка/);
    await expect(runApply(batches, true, true)).rejects.toThrow(/новая картинка/);
    expectNoEffects();
  }
);
