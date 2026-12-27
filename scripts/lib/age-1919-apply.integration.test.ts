// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import { findBatchFiles, type ManifestBatch } from '../../src/lib/services/emoji-batch-import';

// Disposable PostgreSQL test for the AGE-1929 B2 unique sourceRef insert race.
// Run only via `npx tsx scripts/test-age-1919-race-postgres.ts`, which creates and removes
// its own loopback-only PostgreSQL 17 container with --pull=never.
let integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const syntheticHash = createHash('sha256')
  .update(
    JSON.stringify([
      'clickmoji-db-v1',
      'local-integration-fixture',
      '5432',
      'age1919_race',
      'public',
    ])
  )
  .digest('hex');

const { upload } = vi.hoisted(() => ({ upload: vi.fn() }));

vi.mock('../backup/database-target.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../backup/database-target.mjs')>()),
  databaseTargetSha256: () => syntheticHash,
}));
vi.mock('../../src/lib/services/emoji-assets', () => ({ uploadNormalizedEmojiImage: upload }));
vi.mock('uploadthing/server', () => ({ UTApi: class {} }));

import { applyAge1919 } from './age-1919-apply';

const kit = resolve('docs/emoji-batches/age-1919');
const manifest: ManifestBatch[] = JSON.parse(readFileSync(join(kit, 'manifest.json'), 'utf8'));
const batches = manifest.map(({ batch }) => batch);
const cells = manifest.flatMap(({ batch, cells: items }) =>
  items.map((cell) => ({ cell, ref: `${batch}#${cell.cell}` }))
);
const webps = cells.map(({ ref }) =>
  readFileSync(join(kit, 'normalized', `${ref.replace('#', '-')}.webp`))
);
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const image = (key: string) => `https://utfs.io/f/${key}`;
const tag = 'age-1919-retained';
const backupName = 'clickmoji-20261210T120000Z.dump.age';
const backupContent = 'synthetic backup bytes';

describe.skipIf(!integrationUrl)('AGE-1929 B2 insert race on real PostgreSQL', () => {
  let db: PrismaClient;
  let rivalDb: PrismaClient;
  let temp: string;
  let authPath: string;
  let approvalPath: string;
  let receiptPath: string;
  let backupDir: string;
  let categoryIds: string[] = [];
  let initialSnapshot: Array<{
    id: string;
    name: string;
    imageUrl: string | null;
    isCustom: boolean;
  }> = [];
  let oldUrls: string[] = [];
  const files = new Map(batches.map((batch) => [batch, findBatchFiles(kit, batch)] as const));
  const http = vi.fn<typeof fetch>();

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    integrationUrl = await createDatabase(integrationUrl);
    db = new PrismaClient({ adapter: createPrismaPgAdapter(integrationUrl) });
    rivalDb = new PrismaClient({ adapter: createPrismaPgAdapter(integrationUrl) });
  });

  afterAll(async () => {
    await Promise.all([rivalDb?.$disconnect(), db?.$disconnect()]);
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv('DATABASE_URL', integrationUrl!);
    vi.stubEnv('UPLOADTHING_TOKEN', 'test-fixture');
    temp = mkdtempSync(join(tmpdir(), 'age-1919-pg-'));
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
        databaseSha256: syntheticHash,
      })
    );

    await db.$executeRaw`TRUNCATE TABLE emoji_library_items, categories RESTART IDENTITY CASCADE`;
    await db.$executeRaw`DELETE FROM stored_image_files WHERE key <> ''`;

    categoryIds = [];
    initialSnapshot = [];
    oldUrls = [];
    const replacements: Array<{
      category: string;
      expectedImageUrl: string;
      expectedIsCustom: boolean;
    }> = [];
    const retained: Array<{
      name: string;
      categoryId: string;
      libraryId: string;
      sourceRef: string;
      status: number;
      contentType: string;
      sha256: string;
    }> = [];

    for (const [i, { cell }] of cells.entries()) {
      const oldKey = `old-image-key-for-${i}`;
      const oldUrl = cell.action === 'replace' ? image(oldKey) : null;
      const created = await db.category.create({
        data: {
          name: cell.name,
          nameEn: cell.nameEn,
          emoji: '📦',
          order: i,
          imageUrl: oldUrl,
          isCustom: cell.action === 'replace',
        },
      });
      categoryIds.push(created.id);
      initialSnapshot.push({
        id: created.id,
        name: created.name,
        imageUrl: created.imageUrl,
        isCustom: created.isCustom,
      });

      if (oldUrl) {
        oldUrls.push(oldUrl);
        await db.storedImageFile.create({
          data: { key: oldKey, state: 'active' },
        });
        const archive = await db.emojiLibraryItem.create({
          data: {
            name: cell.name,
            nameEn: cell.nameEn,
            imageUrl: `${oldUrl}#${tag}`,
            source: 'upload',
            tags: [tag],
            sourceRef: `${tag}:${created.id}`,
          },
        });
        replacements.push({
          category: cell.name,
          expectedImageUrl: oldUrl,
          expectedIsCustom: true,
        });
        retained.push({
          name: cell.name,
          categoryId: created.id,
          libraryId: archive.id,
          sourceRef: archive.sourceRef!,
          status: 200,
          contentType: 'image/webp',
          sha256: sha256(webps[0]),
        });
      }
    }

    const auth = JSON.stringify({ replacements });
    const kitSha256 = sha256(readFileSync(join(kit, 'SHA256SUMS')));
    const approval = JSON.stringify({
      issue: 'AGE-1919',
      decision: 'accepted',
      operatorDecision: 'Synthetic integration fixture',
      verifiedBackup: backupName,
      backupSha256: sha256(backupContent),
      databaseSha256: syntheticHash,
      kitSha256,
      authSha256: sha256(auth),
    });
    writeFileSync(authPath, auth);
    writeFileSync(approvalPath, approval);
    writeFileSync(
      receiptPath,
      JSON.stringify(
        {
          authSha256: sha256(auth),
          kitSha256,
          approvalSha256: sha256(approval),
          databaseSha256: syntheticHash,
          categoryIds,
          retained,
        },
        null,
        2
      ) + '\n'
    );

    upload.mockImplementation(async ({ productName }) => {
      const i = cells.findIndex(({ cell }) => cell.name === productName);
      return { imageUrl: `https://3kv5vvupx6.ufs.sh/f/new-image-key-for-${i}` };
    });
    http.mockImplementation(async (input, init) => {
      const url = String(input);
      const match = /new-image-key-for-(\d+)$/.exec(url);
      if (match) {
        return new Response(
          init?.method === 'HEAD' ? null : new Uint8Array(webps[Number(match[1])]),
          {
            headers: { 'content-type': 'image/webp' },
          }
        );
      }
      if (oldUrls.includes(url)) {
        return new Response(init?.method === 'HEAD' ? null : new Uint8Array(webps[0]), {
          headers: { 'content-type': 'image/webp' },
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', http);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(temp, { recursive: true, force: true });
  });

  it('rolls back all 19 changes and preserves the foreign row on a unique sourceRef insert race', async () => {
    const rivalRef = cells.at(-1)!.ref;
    const rivalUrl = image('foreign-rival-key-0001');
    let insertedRival = false;

    const openCatalog = async () => {
      const client = new PrismaClient({ adapter: createPrismaPgAdapter(integrationUrl) });
      const origTransaction = client.$transaction.bind(client);
      // Deterministically inject the competing insert on a separate connection right after the
      // in-transaction readCellLibrary recheck returns empty, before cell 19 is created.
      client.$transaction = (async (fn: (tx: unknown) => Promise<unknown>, opts: unknown) => {
        return origTransaction(async (tx) => {
          const origFindMany = tx.emojiLibraryItem.findMany.bind(tx.emojiLibraryItem);
          tx.emojiLibraryItem.findMany = (async (args: unknown) => {
            const rows = await origFindMany(args as never);
            if (!insertedRival) {
              insertedRival = true;
              await rivalDb.emojiLibraryItem.create({
                data: {
                  sourceRef: rivalRef,
                  groupKey: rivalRef,
                  name: 'FOREIGN',
                  nameEn: 'FOREIGN',
                  imageUrl: rivalUrl,
                  source: 'upload',
                  tags: ['foreign-owner'],
                },
              });
            }
            return rows;
          }) as typeof tx.emojiLibraryItem.findMany;
          return fn(tx);
        }, opts as never);
      }) as typeof client.$transaction;
      return client;
    };

    await expect(
      applyAge1919({
        authPath,
        approvalPath,
        receiptPath,
        files,
        replay: false,
        openCatalog,
      })
    ).rejects.toThrow(/ERROR_P2002.*загружено файлов без привязки: 19/);

    expect(insertedRival).toBe(true);
    expect(upload).toHaveBeenCalledTimes(19);

    const afterCategories = await db.category.findMany({
      orderBy: { order: 'asc' },
      select: { id: true, name: true, imageUrl: true, isCustom: true },
    });
    expect(afterCategories).toEqual(initialSnapshot);

    const batchLibraryRows = await db.emojiLibraryItem.findMany({
      where: { sourceRef: { in: cells.map(({ ref }) => ref) } },
      select: { sourceRef: true, name: true, imageUrl: true, tags: true },
    });
    expect(batchLibraryRows).toEqual([
      {
        sourceRef: rivalRef,
        name: 'FOREIGN',
        imageUrl: rivalUrl,
        tags: ['foreign-owner'],
      },
    ]);
  });

  it('commits all 19 cells on first apply and performs 0 uploads/writes on explicit replay', async () => {
    const openCatalog = async () =>
      new PrismaClient({ adapter: createPrismaPgAdapter(integrationUrl) });

    await expect(
      applyAge1919({
        authPath,
        approvalPath,
        receiptPath,
        files,
        replay: false,
        openCatalog,
      })
    ).resolves.toBeUndefined();

    expect(upload).toHaveBeenCalledTimes(19);
    const appliedCategories = await db.category.findMany({
      orderBy: { order: 'asc' },
      select: { imageUrl: true, isCustom: true },
    });
    expect(appliedCategories.every((row) => row.isCustom && row.imageUrl)).toBe(true);
    expect(
      await db.emojiLibraryItem.count({
        where: { sourceRef: { in: cells.map(({ ref }) => ref) } },
      })
    ).toBe(19);

    upload.mockClear();
    await expect(
      applyAge1919({
        authPath,
        approvalPath,
        receiptPath,
        files,
        replay: true,
        openCatalog,
      })
    ).resolves.toBeUndefined();
    expect(upload).not.toHaveBeenCalled();
  });
});
