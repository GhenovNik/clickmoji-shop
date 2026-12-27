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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import { databaseTargetSha256 } from '../backup/database-target.mjs';
import { libpqEnv } from '../backup/config.mjs';
import { main as apply } from '../emoji-import';
import { main as retain } from '../age-1919-retain-category-images';
import { libraryTags, type ManifestBatch } from '../../src/lib/services/emoji-batch-import';
import ConnectionParameters from 'pg/lib/connection-parameters';

const { db, upload } = vi.hoisted(() => ({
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
const kit = resolve('docs/emoji-batches/age-1919');
const manifest: ManifestBatch[] = JSON.parse(readFileSync(join(kit, 'manifest.json'), 'utf8'));
const batches = manifest.map(({ batch }) => batch);
const cells = manifest.flatMap(({ batch, cells: items }) =>
  items.map((cell) => ({ cell, ref: `${batch}#${cell.cell}` }))
);
const dsn = 'postgresql://ep-fixture-pooler.region.aws.neon.tech/fixture';
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const image = (key: string) => `https://3kv5vvupx6.ufs.sh/f/${key}`;
const tag = 'age-1919-retained';
const databaseSha256 = sha256(
  JSON.stringify([
    'clickmoji-db-v1',
    'ep-fixture.region.aws.neon.tech',
    '5432',
    'fixture',
    'public',
  ])
);
const backupName = 'clickmoji-20261210T120000Z.dump.age';
const backupContent = 'synthetic backup bytes';
const webps = cells.map(({ ref }) =>
  readFileSync(join(kit, 'normalized', `${ref.replace('#', '-')}.webp`))
);
const oldArgv = process.argv;
let temp: string;
let authPath: string;
let approvalPath: string;
let receiptPath: string;
let backupDir: string;
let rows: ReturnType<typeof categoryRows>;
let library: ReturnType<typeof appliedLibrary>;
let pins: ReturnType<typeof archiveRows>;
let archiveEvidence: typeof pins;
let wrongImage: string | undefined;
const http = vi.fn<typeof fetch>();

function imageResponse(body: Buffer, method: string | undefined) {
  return new Response(method === 'HEAD' ? null : new Uint8Array(body), {
    headers: { 'content-type': 'image/webp' },
  });
}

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
  backupDir = join(temp, 'backups');
  vi.stubEnv('AGE1919_BACKUP_DIR', backupDir);
  mkdirSync(join(backupDir, 'meta'), { recursive: true });
  writeFileSync(join(backupDir, backupName), backupContent);
  writeFileSync(
    join(backupDir, 'meta', `${backupName}.json`),
    JSON.stringify({
      name: backupName,
      encrypted: true,
      sizeBytes: backupContent.length,
      sha256: sha256(backupContent),
      verify: 'ok',
      verifyScope: 'plaintext',
      counts: { 'public.categories': 19 },
      databaseSha256,
    })
  );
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
    verifiedBackup: backupName,
    backupSha256: sha256(backupContent),
    databaseSha256,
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
      contentType: 'image/webp',
      sha256: sha256(webps[0]),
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
        databaseSha256,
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
    if (query.includes('current_database'))
      return [{ database: 'fixture', schema: 'public', publicRelations: true }];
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
  http.mockImplementation(async (input, init) => {
    const url = String(input);
    const index = appliedLibrary().findIndex(({ imageUrl }) => imageUrl === url);
    if (index !== -1) return imageResponse(webps[index], init?.method);
    if (pins.some(({ url: archived }) => archived.split('#')[0] === url))
      return imageResponse(webps[0], init?.method);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', http);
});

afterEach(() => {
  process.argv = oldArgv;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
  // Under B2 uploads happen outside the lock; the recheck under FOR SHARE still blocks all DB writes.
  expect(db.emojiLibraryItem.create).not.toHaveBeenCalled();
  expect(db.emojiLibraryItem.createMany).not.toHaveBeenCalled();
  expect(db.category.updateMany).not.toHaveBeenCalled();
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
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  writeFileSync(receiptPath, JSON.stringify({ ...receipt, databaseSha256: '0'.repeat(64) }));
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
  // First apply now verifies all 5 old URLs and 19 new objects before committing.
  expect(http.mock.calls.filter(([, init]) => init?.method === 'GET')).toHaveLength(24);
  await expect(runVerify()).resolves.toBeUndefined();
  expect(http.mock.calls.filter(([, init]) => init?.method === 'GET')).toHaveLength(48);
});

it('an explicitly requested replay checks all bindings and performs no upload or database write', async () => {
  installResult();
  await runApply(batches, true, true);
  expectNoEffects();
});

it('pin requires the operator file before HTTP or database effects', async () => {
  await expect(runPin(false)).rejects.toThrow(/approval.json/);
  expect(http).not.toHaveBeenCalled();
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

/** Answers for the first `count` old pictures instead of the picture itself. */
function breakOldPictures(count: number, answer: (method?: string) => Response) {
  const broken = pins.slice(0, count).map(({ url }) => url.split('#')[0]);
  const fetchFixture = http.getMockImplementation()!;
  http.mockImplementation(async (input, init) =>
    broken.includes(String(input)) ? answer(init?.method) : fetchFixture(input, init)
  );
}

it.each([
  [5, 404],
  [2, 410],
])('replaces %i old pictures that answer %i and records them as gone', async (count, status) => {
  const log = vi.spyOn(console, 'log');
  breakOldPictures(count, () => new Response(null, { status }));
  rmSync(receiptPath);
  await expect(runPin()).resolves.toBeUndefined();
  const { retained } = JSON.parse(readFileSync(receiptPath, 'utf8'));
  expect(retained.map((row: { status: number }) => row.status)).toEqual([
    ...Array(count).fill(status),
    ...Array(5 - count).fill(200),
  ]);
  expect(retained[0]).not.toHaveProperty('sha256');
  expect(retained[0]).not.toHaveProperty('contentType');
  await runApply();
  expect(upload).toHaveBeenCalledTimes(19);
  await expect(runVerify()).resolves.toBeUndefined();
  expect(log).toHaveBeenLastCalledWith(
    expect.stringContaining(`${5 - count} из 5 прежних картинок читаются, ${count} удалены`)
  );
});

it.each([
  ['403', () => new Response(null, { status: 403 })],
  ['500', () => new Response(null, { status: 500 })],
  [
    'HEAD_GET_MISMATCH',
    (method?: string) => new Response(null, { status: method === 'HEAD' ? 200 : 404 }),
  ],
  [
    'NETWORK_ERROR',
    () => {
      throw new Error('offline');
    },
  ],
])('stops before any write when an old picture answers %s', async (said, answer) => {
  breakOldPictures(1, answer);
  rmSync(receiptPath);
  await expect(runPin()).rejects.toThrow(new RegExp(`прежняя картинка.*${said}`));
  expect(existsSync(receiptPath)).toBe(false);
  expectNoEffects();
});

describe.each([405, 501])('an old picture whose HEAD answers %i', (head) => {
  /** HEAD proves nothing here, so no GET answer may be taken for an agreed one. */
  const unproven = (get: number) => {
    const fetchFixture = http.getMockImplementation()!;
    const url = pins[0].url.split('#')[0];
    http.mockImplementation(async (input, init) => {
      if (String(input) !== url) return fetchFixture(input, init);
      if (init?.method === 'HEAD') return new Response(null, { status: head });
      return get === 200 ? fetchFixture(input, init) : new Response(null, { status: get });
    });
  };
  const refusal = /прежняя картинка.*HEAD_GET_MISMATCH/;

  it.each([200, 404, 410])('stops pin before any write when GET answers %i', async (get) => {
    unproven(get);
    rmSync(receiptPath);
    await expect(runPin()).rejects.toThrow(refusal);
    expect(existsSync(receiptPath)).toBe(false);
    expectNoEffects();
  });

  it.each([200, 404, 410])('stops apply, verify and replay when GET answers %i', async (get) => {
    if (get !== 200) {
      breakOldPictures(1, () => new Response(null, { status: get }));
      rmSync(receiptPath);
      await runPin();
      vi.clearAllMocks();
    }
    unproven(get);
    await expect(runApply()).rejects.toThrow(refusal);
    expectNoEffects();
    installResult();
    await expect(runVerify()).rejects.toThrow(refusal);
    await expect(runApply(batches, true, true)).rejects.toThrow(refusal);
    expectNoEffects();
  });
});

it('stops when an old picture kept by the receipt has disappeared since', async () => {
  breakOldPictures(1, () => new Response(null, { status: 404 }));
  await expect(runApply()).rejects.toThrow(/расходятся с квитанцией/);
  expect(upload).not.toHaveBeenCalled();
  expect(db.category.updateMany).not.toHaveBeenCalled();
});

it.each([{ status: 404, sha256: 'a'.repeat(64) }, { status: 500 }, { status: 200 }])(
  'rejects a receipt with the malformed old picture %j',
  async (proof) => {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    const { name, categoryId, libraryId, sourceRef } = receipt.retained[0];
    receipt.retained[0] = { name, categoryId, libraryId, sourceRef, ...proof };
    writeFileSync(receiptPath, JSON.stringify(receipt));
    await expect(runApply()).rejects.toThrow(/Квитанция не совпадает/);
    expectNoEffects();
  }
);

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
    const pin = await runPin().then(
      () => 'success',
      (error: Error) => error.message
    );
    expect(existsSync(receiptPath), pin).toBe(false);
    expect(pin).toMatch(/фактическая БД или схема/);
    expect(http).not.toHaveBeenCalled();
    writeFileSync(receiptPath, savedReceipt);
    await expect(runApply()).rejects.toThrow(/фактическая БД или схема/);
    expectNoEffects();
  }
);

it('rejects a named backup of another database before fresh pin writes', async () => {
  const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  const metadata = join(backupDir, 'meta', `${approval.verifiedBackup}.json`);
  const validMetadata = JSON.parse(readFileSync(metadata, 'utf8'));
  writeFileSync(metadata, JSON.stringify({ ...validMetadata, databaseSha256: '0'.repeat(64) }));
  const savedReceipt = readFileSync(receiptPath);
  rmSync(receiptPath);
  const pin = await runPin().then(
    () => 'success',
    (error: Error) => error.message
  );
  expect(existsSync(receiptPath), pin).toBe(false);
  expect(pin).toMatch(/verified backup/i);
  expect(http).not.toHaveBeenCalled();
  expect(db.$queryRaw).not.toHaveBeenCalled();
  writeFileSync(receiptPath, savedReceipt);
  await expect(runApply()).rejects.toThrow(/verified backup/i);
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
    const url = rows[last].imageUrl;
    const fetchFixture = http.getMockImplementation()!;
    http.mockImplementation(async (input, init) => {
      if (String(input) !== url) return fetchFixture(input, init);
      if (variant === 'unavailable') return new Response(null, { status: 404 });
      return imageResponse(webps[0], init?.method);
    });
    const reason =
      variant === 'unavailable' ? /новая картинка.*HTTP 404/ : /новая картинка.*принятым WebP/;
    await expect(runVerify()).rejects.toThrow(reason);
    await expect(runApply(batches, true, true)).rejects.toThrow(reason);
    expectNoEffects();
  }
);

it('never requests a redirect outside the allowed UploadThing origins', async () => {
  installResult();
  const url = rows[0].imageUrl;
  const fetchFixture = http.getMockImplementation()!;
  http.mockImplementation(async (input, init) =>
    String(input) === url
      ? new Response(null, {
          status: 302,
          headers: { location: 'https://example.org/f/new-image-key-for-0' },
        })
      : fetchFixture(input, init)
  );
  await expect(runVerify()).rejects.toThrow(/новая картинка.*NETWORK_ERROR/);
  expect(
    http.mock.calls.every(
      ([input, init]) => String(input).startsWith(image('')) && init?.redirect === 'manual'
    )
  ).toBe(true);
});

it('rejects unsupported batch syntax before touching the ordinary catalogue', async () => {
  writeFileSync(join(temp, 'batch-001-1.png'), Buffer.from('only an ordinary batch'));
  process.argv = [
    'node',
    'test',
    '--dir',
    temp,
    '--out',
    join(temp, 'out'),
    '--apply',
    '--batch=001',
  ];
  await expect(apply()).rejects.toThrow(/Неизвестный аргумент/);
  expect(db.category.findMany).not.toHaveBeenCalled();
  expectNoEffects();
});

function runTarget() {
  process.argv = ['node', 'test', 'target'];
  return retain();
}

function writeProofForDsn(targetDsn: string) {
  const url = new URL(targetDsn);
  const dbName = decodeURIComponent(url.pathname.slice(1));
  const rawHash = sha256(
    JSON.stringify([
      'clickmoji-db-v1',
      url.hostname
        .toLowerCase()
        .replace(/^(ep-[a-z0-9-]+)-pooler(?=\.[a-z0-9.-]+\.neon\.tech$)/, '$1'),
      url.port || '5432',
      dbName,
      'public',
    ])
  );
  const auth = readFileSync(authPath);
  const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  const nextApproval = JSON.stringify({ ...approval, databaseSha256: rawHash });
  writeFileSync(approvalPath, nextApproval);
  const metadataPath = join(backupDir, 'meta', `${backupName}.json`);
  const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
  writeFileSync(metadataPath, JSON.stringify({ ...metadata, databaseSha256: rawHash }));
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  writeFileSync(
    receiptPath,
    JSON.stringify(
      {
        ...receipt,
        databaseSha256: rawHash,
        approvalSha256: sha256(nextApproval),
        authSha256: sha256(auth),
      },
      null,
      2
    ) + '\n'
  );
  return { rawHash, dbName };
}

// AGE-1929 B1: rejected DSN forms (new failures vs controls already refused on 010136f3).
it.each([
  ['localhost', 'postgresql://localhost/fixture', {}, 'host.docker.internal', 'localhost'],
  ['127.0.0.1', 'postgresql://127.0.0.1/fixture', {}, 'host.docker.internal', '127.0.0.1'],
  ['127.0.0.2', 'postgresql://127.0.0.2/fixture', {}, '127.0.0.2', '127.0.0.2'],
  ['ipv6 loopback', 'postgresql://[::1]/fixture', {}, '::1', '::1'],
  [
    'host.docker.internal',
    'postgresql://host.docker.internal/fixture',
    {},
    'host.docker.internal',
    'host.docker.internal',
  ],
  ['arbitrary IPv4', 'postgresql://10.0.0.1/fixture', {}, '10.0.0.1', '10.0.0.1'],
  [
    'non-Neon hostname',
    'postgresql://db.example.test/fixture',
    {},
    'db.example.test',
    'db.example.test',
  ],
  [
    'encoded multi-host',
    'postgresql://ep-fixture.region.aws.neon.tech%2Cep-other.region.aws.neon.tech/fixture',
    {},
    null,
    null,
  ],
  ['trailing dot', 'postgresql://ep-fixture.region.aws.neon.tech./fixture', {}, null, null],
  [
    'non-5432 port',
    'postgresql://ep-fixture.region.aws.neon.tech:6543/fixture',
    {},
    'ep-fixture.region.aws.neon.tech',
    'ep-fixture.region.aws.neon.tech',
  ],
  [
    'double pooler',
    'postgresql://ep-fixture-pooler-pooler.region.aws.neon.tech/fixture',
    {},
    null,
    null,
  ],
  ['percent-encoded socket', 'postgresql://%2Fvar%2Frun%2Fpostgresql/fixture', {}, null, null],
  [
    'PGPORT override on default-port Neon DSN',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture',
    { PGPORT: '6543' },
    'ep-fixture.region.aws.neon.tech',
    'ep-fixture.region.aws.neon.tech',
  ],
  [
    'PGHOST override',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture',
    { PGHOST: 'other.example.test' },
    null,
    null,
  ],
  [
    'PGHOSTADDR override',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture',
    { PGHOSTADDR: '127.0.0.1' },
    null,
    null,
  ],
  [
    'PGDATABASE override',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture',
    { PGDATABASE: 'other' },
    null,
    null,
  ],
  [
    'PGSERVICE override',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture',
    { PGSERVICE: 'prod' },
    null,
    null,
  ],
  [
    'PGSERVICEFILE override',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture',
    { PGSERVICEFILE: '/tmp/pg_service.conf' },
    null,
    null,
  ],
] as const)(
  'B1 rejects %s in target, pin, apply and verify even with matching old proof',
  async (_label, badDsn, envOverrides, expectedBackupHost, expectedPrismaHost) => {
    // Check effective addresses directly on both sides where applicable.
    if (expectedBackupHost) {
      expect(libpqEnv(badDsn).PGHOST).toBe(expectedBackupHost);
    }
    if (expectedPrismaHost) {
      const prevEnv = { ...process.env };
      try {
        Object.assign(process.env, envOverrides);
        const params = new ConnectionParameters({ connectionString: badDsn } as never);
        expect(params.host).toBe(expectedPrismaHost);
        const pgPortOverride = (envOverrides as Record<string, string | undefined>).PGPORT;
        if (pgPortOverride) expect(params.port).toBe(Number(pgPortOverride));
      } finally {
        for (const key of Object.keys(envOverrides)) {
          if (key in prevEnv) process.env[key] = prevEnv[key];
          else delete process.env[key];
        }
      }
    }

    vi.stubEnv('DATABASE_URL', badDsn);
    for (const [key, value] of Object.entries(envOverrides)) vi.stubEnv(key, value);
    writeProofForDsn(badDsn);

    await expect(runTarget()).rejects.toThrow(/поддерживаемую цель AGE-1919/);
    await expect(runPin()).rejects.toThrow(/поддерживаемую цель AGE-1919/);
    await expect(runApply()).rejects.toThrow(/поддерживаемую цель AGE-1919/);
    await expect(runVerify()).rejects.toThrow(/поддерживаемую цель AGE-1919/);

    expect(createPrismaPgAdapter).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expectNoEffects();
  }
);

// AGE-1929 B1 control forms (already rejected on 010136f3).
it.each([
  [
    'control: query host param',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture?host=other.test',
    {},
  ],
  [
    'control: query port param',
    'postgresql://ep-fixture.region.aws.neon.tech:5432/fixture?port=6543',
    {},
  ],
  [
    'control: query hostaddr param',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture?hostaddr=127.0.0.1',
    {},
  ],
  [
    'control: query options param',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture?options=-csearch_path%3Dother',
    {},
  ],
  ['control: unix socket query', 'postgresql:///fixture?host=/var/run/postgresql', {}],
  [
    'control: PGOPTIONS override',
    'postgresql://ep-fixture.region.aws.neon.tech/fixture',
    { PGOPTIONS: '-csearch_path=other' },
  ],
] as const)('B1 %s stops before any DB, HTTP or upload', async (_label, badDsn, envOverrides) => {
  vi.stubEnv('DATABASE_URL', badDsn);
  for (const [key, value] of Object.entries(envOverrides)) vi.stubEnv(key, value);

  await expect(runTarget()).rejects.toThrow(/поддерживаемую цель AGE-1919/);
  await expect(runPin()).rejects.toThrow(/поддерживаемую цель AGE-1919/);
  await expect(runApply()).rejects.toThrow(/поддерживаемую цель AGE-1919/);
  await expect(runVerify()).rejects.toThrow(/поддерживаемую цель AGE-1919/);
  expect(createPrismaPgAdapter).not.toHaveBeenCalled();
  expect(db.$queryRaw).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
  expectNoEffects();
});

it('B1 accepts a direct Neon backup for a pooler write and rejects another endpoint', async () => {
  const direct = 'postgresql://ep-fixture.region.aws.neon.tech:5432/fixture?sslmode=require';
  const pooler = 'postgresql://ep-fixture-pooler.region.aws.neon.tech/fixture?sslmode=require';
  const other = 'postgresql://ep-other-pooler.region.aws.neon.tech/fixture?sslmode=require';

  expect(libpqEnv(direct).PGHOST).toBe('ep-fixture.region.aws.neon.tech');
  expect(libpqEnv(direct).PGPORT).toBe('5432');
  expect(databaseTargetSha256(direct, 'fixture', 'public')).toBe(databaseSha256);
  expect(databaseTargetSha256(pooler, 'fixture', 'public')).toBe(databaseSha256);
  expect(databaseTargetSha256(other, 'fixture', 'public')).not.toBe(databaseSha256);

  // Another Neon endpoint must be refused even though the format is valid.
  vi.stubEnv('DATABASE_URL', other);
  await expect(runPin()).rejects.toThrow(/другая целевая БД|verified backup/i);
  await expect(runApply()).rejects.toThrow(/другая целевая БД|verified backup/i);
  expectNoEffects();

  // Direct backup + pooler write passes and passes the exact pooler DSN to Prisma.
  vi.stubEnv('DATABASE_URL', pooler);
  await expect(runApply()).resolves.toBeUndefined();
  expect(createPrismaPgAdapter).toHaveBeenCalledWith(pooler);
  expect(upload).toHaveBeenCalledTimes(19);
  expect(db.category.updateMany).toHaveBeenCalledTimes(19);
});

// AGE-1929 B2: first apply verifies all 19 new bytes and 5 old URLs before committing.
it.each(['new wrong bytes', 'new 404', 'old 404', 'old changed bytes'] as const)(
  'B2 first apply writes nothing when %s',
  async (variant) => {
    const newUrl = appliedLibrary().at(-1)!.imageUrl;
    const oldUrl = pins.at(-1)!.url.split('#')[0];
    const fetchFixture = http.getMockImplementation()!;
    http.mockImplementation(async (input, init) => {
      const url = String(input);
      if (variant === 'new wrong bytes' && url === newUrl) {
        return imageResponse(webps[0], init?.method);
      }
      if (variant === 'new 404' && url === newUrl) {
        return new Response(null, { status: 404 });
      }
      if (variant === 'old 404' && url === oldUrl) {
        return new Response(null, { status: 404 });
      }
      if (variant === 'old changed bytes' && url === oldUrl) {
        return imageResponse(webps[1], init?.method);
      }
      return fetchFixture(input, init);
    });

    await expect(runApply()).rejects.toThrow(
      variant.startsWith('old') ? /прежн/i : /новая картинка/i
    );
    expect(db.category.updateMany).not.toHaveBeenCalled();
    expect(db.emojiLibraryItem.create).not.toHaveBeenCalled();
    expect(db.emojiLibraryItem.createMany).not.toHaveBeenCalled();
    if (variant.startsWith('old')) {
      expect(upload).not.toHaveBeenCalled();
    } else {
      expect(upload).toHaveBeenCalledTimes(19);
    }
  }
);

it('B2 reports unbound uploads and never runs uploads or HTTP inside the transaction', async () => {
  let inTransaction = false;
  const uploadInTx: boolean[] = [];
  const httpInTx: boolean[] = [];
  const precheckLockQueries: string[] = [];

  db.$transaction.mockImplementation(async (work) => {
    inTransaction = true;
    try {
      return await work(db);
    } finally {
      inTransaction = false;
    }
  });
  const baseQueryRaw = db.$queryRaw.getMockImplementation()!;
  db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const query = strings.join(' ');
    if (!inTransaction && (query.includes('FOR UPDATE') || query.includes('FOR SHARE'))) {
      precheckLockQueries.push(query);
    }
    return baseQueryRaw(strings);
  });
  const baseUpload = upload.getMockImplementation()!;
  upload.mockImplementation(async (args) => {
    uploadInTx.push(inTransaction);
    return baseUpload(args);
  });
  const baseHttp = http.getMockImplementation()!;
  http.mockImplementation(async (input, init) => {
    httpInTx.push(inTransaction);
    return baseHttp(input, init);
  });

  const lastUrl = appliedLibrary().at(-1)!.imageUrl;
  http.mockImplementation(async (input, init) => {
    httpInTx.push(inTransaction);
    if (String(input) === lastUrl) return new Response(null, { status: 404 });
    return baseHttp(input, init);
  });

  await expect(runApply()).rejects.toThrow(/загружено файлов без привязки: 19/);
  expect(uploadInTx).toHaveLength(19);
  expect(uploadInTx.every((flag) => flag === false)).toBe(true);
  expect(httpInTx.length).toBeGreaterThanOrEqual(24);
  expect(httpInTx.every((flag) => flag === false)).toBe(true);
  expect(precheckLockQueries).toEqual([]);
  expect(db.category.updateMany).not.toHaveBeenCalled();
  expect(db.emojiLibraryItem.create).not.toHaveBeenCalled();
});

it.each(['category changed', 'archive missing', 'library cell appeared'] as const)(
  'B2 cancels the entire write when %s during preparation (controlled order)',
  async (mutation) => {
    let uploadCount = 0;
    const baseUpload = upload.getMockImplementation()!;
    upload.mockImplementation(async (args) => {
      const result = await baseUpload(args);
      uploadCount += 1;
      if (uploadCount === 19) {
        if (mutation === 'category changed') rows[0].imageUrl = image('concurrent-edit-key');
        if (mutation === 'archive missing') archiveEvidence = pins.slice(0, 4);
        if (mutation === 'library cell appeared') library = [appliedLibrary().at(-1)!];
      }
      return result;
    });

    await expect(runApply()).rejects.toThrow(
      mutation === 'category changed'
        ? /первой записи/
        : mutation === 'archive missing'
          ? /независимой ссылки/
          : /первой записи/
    );
    expect(db.category.updateMany).not.toHaveBeenCalled();
    expect(db.emojiLibraryItem.create).not.toHaveBeenCalled();
  }
);

it('B2 publishes the exact URL and key returned by the uploader and verified by HTTP', async () => {
  const customUrl = (i: number) => `https://3kv5vvupx6.ufs.sh/f/verified-upload-key-${i}`;
  const fetchedUrls: string[] = [];
  const writtenLibraryUrls: string[] = [];
  const writtenCategoryUrls: string[] = [];

  upload.mockImplementation(async ({ productName }) => {
    const i = cells.findIndex(({ cell }) => cell.name === productName);
    return { imageUrl: customUrl(i) };
  });
  http.mockImplementation(async (input, init) => {
    const url = String(input);
    fetchedUrls.push(url);
    const match = /verified-upload-key-(\d+)$/.exec(url);
    if (match) return imageResponse(webps[Number(match[1])], init?.method);
    if (pins.some(({ url: archived }) => archived.split('#')[0] === url)) {
      return imageResponse(webps[0], init?.method);
    }
    return new Response(null, { status: 404 });
  });
  db.emojiLibraryItem.create.mockImplementation(async ({ data }) => {
    writtenLibraryUrls.push(data.imageUrl);
    const row = { ...data, id: `stored-${data.sourceRef}` };
    library.push(row);
    return row;
  });
  db.category.updateMany.mockImplementation(async ({ where, data }) => {
    writtenCategoryUrls.push(data.imageUrl);
    const row = rows.find(({ id }) => where.id === id);
    Object.assign(row!, data);
    return { count: 1 };
  });

  await expect(runApply()).resolves.toBeUndefined();
  const expected = cells.map((_, i) => customUrl(i));
  for (const url of expected) {
    expect(fetchedUrls).toContain(url);
  }
  expect(writtenLibraryUrls).toEqual(expected);
  expect(writtenCategoryUrls).toEqual(expected);
});

it('B2 does not adopt or update a competing library row inserted after recheck', async () => {
  const competing = {
    ...appliedLibrary()[0],
    id: 'foreign-row',
    imageUrl: image('foreign-key-00001'),
  };
  const updateSpy = vi.fn();
  (db.emojiLibraryItem as Record<string, unknown>).updateMany = updateSpy;
  db.emojiLibraryItem.create.mockImplementationOnce(async () => {
    library.push(competing);
    const error = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    throw error;
  });

  await expect(runApply()).rejects.toThrow(/P2002|Unique|загружено файлов без привязки/);
  expect(updateSpy).not.toHaveBeenCalled();
  expect(db.category.updateMany).not.toHaveBeenCalled();
});

it('FR-6 refuses combining AGE-2039 plan flags with AGE-1919 batches before any effect', async () => {
  const missingPlan = join(temp, 'does-not-exist-plan.json');
  process.argv = [
    'node',
    'test',
    '--dir',
    kit,
    '--out',
    join(temp, 'out'),
    '--apply',
    '--batch',
    batches.join(','),
    '--replace-auth',
    authPath,
    '--age-1919-approval',
    approvalPath,
    '--age-1919-receipt',
    receiptPath,
    '--expected-plan',
    missingPlan,
    '--expected-plan-sha256',
    '0'.repeat(64),
  ];
  await expect(apply()).rejects.toThrow(/AGE-2039.*AGE-1919/);
  expect(createPrismaPgAdapter).not.toHaveBeenCalled();
  expect(db.$queryRaw).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
  expectNoEffects();

  process.argv = [
    'node',
    'test',
    '--dir',
    kit,
    '--out',
    join(temp, 'out'),
    '--check-catalog',
    '--batch',
    batches[0],
    '--plan-out',
    join(temp, 'plan.json'),
  ];
  await expect(apply()).rejects.toThrow(/AGE-2039.*AGE-1919/);
  expect(existsSync(join(temp, 'plan.json'))).toBe(false);
  expectNoEffects();
});

it('B2 refuses duplicate or old storage keys returned by the uploader before writing', async () => {
  upload.mockImplementation(async ({ productName }) => {
    const i = cells.findIndex(({ cell }) => cell.name === productName);
    return {
      imageUrl: i === 1 ? image('new-image-key-for-0') : image(`new-image-key-for-${i}`),
    };
  });
  await expect(runApply()).rejects.toThrow(/недопустимый или повторяющийся URL\/ключ/);
  expect(db.category.updateMany).not.toHaveBeenCalled();
  expect(db.emojiLibraryItem.create).not.toHaveBeenCalled();
});
