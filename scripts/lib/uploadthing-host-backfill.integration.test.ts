// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';
import { canonicalStoredImageKey } from '@/lib/services/stored-image-references';
import { useDisposableDatabase } from '@/test/own-database';
import { applyHostBackfill, planHostBackfill } from './uploadthing-host-backfill';

const template = process.env.INTEGRATION_DATABASE_URL;
const old = (key: string) => `https://utfs.io/f/${key}`;
const current = (key: string) => `https://3kv5vvupx6.ufs.sh/f/${key}`;
const image = async () => new Response(null, { headers: { 'Content-Type': 'image/webp' } });
const localizedImages = {
  es: old('Es'),
  en: old('En'),
  other: old('Other'),
  de: 'https://example.org/d',
};
const pictures = { imageUrl: old('Main'), imageUrlEn: old('En'), localizedImages };

describe.skipIf(!template)('UploadThing hosts on disposable PostgreSQL', () => {
  const createDatabase = useDisposableDatabase();
  let db: PrismaClient;
  let url: string;
  let dir: string;
  let file: string;

  function cli(...args: string[]) {
    return spawnSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/uploadthing-host-backfill.ts', ...args],
      {
        env: { ...process.env, DATABASE_URL: url },
        encoding: 'utf8',
      }
    );
  }

  async function snapshot() {
    const tables = await db.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
    const rows: Record<string, unknown> = {};
    for (const { tablename } of tables) {
      const table = Prisma.raw(`"${tablename.replaceAll('"', '""')}"`);
      rows[tablename] = await db.$queryRaw`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY 1`;
    }
    return rows;
  }

  beforeAll(async () => {
    if (new URL(template!).pathname !== '/uploadthing_host_test')
      throw new Error('Use the Docker runner');
    url = await createDatabase(template);
    db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'uploadthing-host-'));
    file = join(dir, 'before.json');
    await db.$executeRaw`TRUNCATE users, categories, emoji_library_items, list_history_items CASCADE`;
    await db.storedImageFile.deleteMany({ where: { key: { not: '' } } });
    await db.user.create({ data: { id: 'u', email: 'u@test.invalid', image: old('Avatar') } });
    await db.category.create({
      data: {
        id: 'c',
        name: 'Fruit',
        nameEn: 'Fruit',
        order: 1,
        emoji: old('Icon'),
        imageUrl: old('Cat'),
      },
    });
    const base = { categoryId: 'c', emoji: old('Icon') };
    await db.product.create({
      data: { id: 'p', name: 'Apple', nameEn: 'Apple', ...base, ...pictures },
    });
    await db.product.create({
      data: {
        id: 'private',
        name: 'Pear',
        nameEn: 'Pear',
        ...base,
        imageUrl: '/api/personal-emoji/token',
        imageUrlEn: old('signed?x=1'),
        isGlobal: false,
        createdById: 'u',
      },
    });
    await db.productVariant.create({
      data: {
        productId: 'p',
        name: 'Red',
        nameEn: 'Red',
        emoji: '',
        ...pictures,
      },
    });
    await db.emojiLibraryItem.create({
      data: { name: 'Apple', source: 'batch', imageUrl: old('Main') },
    });
    await db.list.create({ data: { id: 'l', name: 'Test', userId: 'u' } });
    await db.listHistory.create({ data: { id: 'h', listName: 'Test', listId: 'l', userId: 'u' } });
    await db.listHistoryItem.create({
      data: {
        id: 'i',
        historyId: 'h',
        productName: 'Apple',
        categoryName: 'Fruit',
        productEmoji: '',
        addedAt: new Date(),
        productImageUrl: old('Main'),
        productImageUrlEn: old('En'),
        localizedImages,
      },
    });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC-4: defaults to counts only, including unrecognized URLs and count-only emoji', async () => {
    const before = await snapshot();
    const result = cli();
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.counts).toMatchObject({
      'products.imageUrl': 1,
      'products.imageUrlEn': 1,
      'products.localizedImages.es': 1,
      'products.emoji': 2,
      'categories.emoji': 1,
      'list_history_items.localizedImages.other': 1,
    });
    expect(report.nonPlainLegacy).toEqual({ 'products.imageUrlEn': 1 });
    expect(report.foreign).toEqual({
      'products.localizedImages.de': 1,
      'product_variants.localizedImages.de': 1,
      'list_history_items.localizedImages.de': 1,
    });
    expect(report.unknown).toEqual({});
    expect(report.legacyPictureRefs).toBe(18);
    expect(report.legacyEmojiRefs).toBe(3);
    expect(result.stdout).not.toContain('signed?');
    expect(await snapshot()).toEqual(before);
  });

  it('AC-5/6/10, INV-1: changes only hosts, once, and reverts exactly', async () => {
    await db.storedImageFile.create({ data: { key: 'Main', state: 'active' } });
    const before = await snapshot();
    const head = vi.fn(image);
    const plan = await planHostBackfill(db);
    expect(plan.changes).toHaveLength(17);
    await applyHostBackfill(db, plan, file, head);
    expect(head).toHaveBeenCalledTimes(5);
    expect(JSON.parse(readFileSync(file, 'utf8')).changes).toEqual(plan.changes);
    const after = await snapshot();
    // Independent projection: no timestamp, avatar, emoji, personal, signed or foreign URL changes.
    const expected = JSON.stringify(before).replaceAll(
      /https:\/\/utfs\.io\/f\/(Main|Es|En|Other|Cat)"/g,
      (_, key) => `${current(key)}"`
    );
    expect(after).toEqual(JSON.parse(expected));
    for (const change of plan.changes) {
      const rows = after[change.table] as { row: Record<string, unknown> }[];
      const row = rows.find(({ row }) => row.id === change.id)!.row;
      const value =
        change.locale === null
          ? row[change.column]
          : (row.localizedImages as Record<string, string>)[change.locale];
      expect(canonicalStoredImageKey(value as string)).toBe(canonicalStoredImageKey(change.old));
    }
    const second = await planHostBackfill(db);
    expect(second.changes).toEqual([]);
    expect(second.legacyPictureRefs).toBe(1); // The signed URL still needs the old host.
    await applyHostBackfill(db, second, join(dir, 'empty.json'), head);
    expect(await snapshot()).toEqual(after);
    const result = cli('--revert', file);
    expect(result.status, result.stderr).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  it('changes a picture deleted on both hosts and names its key', async () => {
    const gone = vi.fn(async (url: Parameters<typeof fetch>[0]) =>
      String(url).endsWith('/Cat') ? new Response(null, { status: 404 }) : image()
    );
    const plan = await planHostBackfill(db);
    expect(await applyHostBackfill(db, plan, file, gone)).toEqual({ gone: ['Cat'] });
    expect((await db.category.findUniqueOrThrow({ where: { id: 'c' } })).imageUrl).toBe(
      current('Cat')
    );
    expect((await planHostBackfill(db)).changes).toEqual([]);
  });

  it('AC-7: reports a unique library collision and exits nonzero without writes', async () => {
    await db.emojiLibraryItem.create({
      data: { name: 'Duplicate', source: 'batch', imageUrl: current('Main') },
    });
    const before = await snapshot();
    expect(JSON.parse(cli().stdout).collisions).toEqual(['Main']);
    const result = cli('--apply', '--backup', file);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/collision/i);
    expect(existsSync(file)).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it('AC-8: names unavailable keys and refuses the entire plan with real guards installed', async () => {
    await db.storedImageFile.createMany({
      data: [
        { key: 'Es', state: 'deleted' },
        { key: 'Cat', state: 'pending' },
      ],
    });
    await expect(
      db.category.update({ where: { id: 'c' }, data: { imageUrl: current('Cat') } })
    ).rejects.toThrow();
    const before = await snapshot();
    expect(JSON.parse(cli().stdout).blocked).toEqual([
      { key: 'Cat', state: 'pending' },
      { key: 'Es', state: 'deleted' },
    ]);
    const head = vi.fn(image);
    await expect(applyHostBackfill(db, await planHostBackfill(db), file, head)).rejects.toThrow(
      /unavailable/i
    );
    expect(head).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('N1: distinguishes the actual host from lookalikes and never logs URL text', async () => {
    await db.category.update({ where: { id: 'c' }, data: { emoji: 'https://utfs.io/f/icon#tag' } });
    await db.product.update({
      where: { id: 'private' },
      data: {
        localizedImages: {
          xx: 'https://UTFS.IO:443/f/Key#secret',
          yy: 'https://utfs.io.example/f/Key',
          zz: 'https://example.org/f/Key?origin=utfs.io',
          aa: 'https://utfs.io./unknown',
          bb: 'not a URL',
          cc: '//utfs.io/f/Key',
        },
      },
    });
    const result = cli();
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.nonPlainLegacy).toEqual({
      'products.imageUrlEn': 1,
      'categories.emoji': 1,
      'products.localizedImages.xx': 1,
      'products.localizedImages.aa': 1,
      'products.localizedImages.cc': 1,
    });
    expect(report.foreign).toMatchObject({
      'products.localizedImages.yy': 1,
      'products.localizedImages.zz': 1,
    });
    expect(report.unknown).toEqual({ 'products.localizedImages.bb': 1 });
    expect(report.legacyPictureRefs).toBe(21);
    expect(report.legacyEmojiRefs).toBe(3);
    expect(result.stdout).not.toMatch(/utfs|example|secret|signed|personal-emoji|not a URL/);
  });

  it('N2: explains why a file alone does not authorize revert', () => {
    const help = cli('--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/file alone.*not.*commit/i);
    expect(help.stdout).toMatch(/revert only.*committed/i);
  });

  it.each(['pending', 'deleted'] as const)(
    'B2: refuses late %s when another field already holds the destination',
    async (state) => {
      // The trigger checks NEW urls EXCEPT OLD urls. This copy adds no new raw URL.
      await db.product.update({
        where: { id: 'private' },
        data: {
          imageUrlEn: old('Late'),
          localizedImages: { en: current('Late') },
        },
      });
      if (state === 'deleted')
        await db.storedImageFile.create({ data: { key: 'Late', state: 'active' } });
      const plan = await planHostBackfill(db);
      expect(plan.blocked).toEqual([]);
      let afterHead: Awaited<ReturnType<typeof snapshot>> | undefined;
      const head = async (url: string | URL | Request) => {
        const response = await image();
        if (url === current('Late')) {
          await db.storedImageFile.upsert({
            where: { key: 'Late' },
            create: { key: 'Late', state },
            update: { state },
          });
          afterHead = await snapshot();
        }
        return response;
      };
      await expect(applyHostBackfill(db, plan, file, head)).rejects.toThrow(/unavailable.*Late/i);
      expect(afterHead).toBeDefined();
      expect(await snapshot()).toEqual(afterHead);
      expect(existsSync(file)).toBe(false);
    }
  );

  it('B2: a previously registered active key disappearing is not a fresh unclaimed key', async () => {
    await db.storedImageFile.create({ data: { key: 'Cat', state: 'active' } });
    const plan = await planHostBackfill(db);
    await db.storedImageFile.delete({ where: { key: 'Cat' } });
    const before = await snapshot();
    await expect(applyHostBackfill(db, plan, file, image)).rejects.toThrow(/changed/i);
    expect(await snapshot()).toEqual(before);
    expect(existsSync(file)).toBe(false);
  });

  it('B2: refuses a competing storage writer instead of waiting with catalog locks', async () => {
    const plan = await planHostBackfill(db);
    const before = await snapshot();
    await db.$transaction(async (writer) => {
      await writer.$executeRaw`LOCK TABLE stored_image_files IN ROW EXCLUSIVE MODE`;
      await expect(applyHostBackfill(db, plan, file, image)).rejects.toThrow(/storage lock/i);
    });
    expect(await snapshot()).toEqual(before);
    expect(existsSync(file)).toBe(false);
  });

  it('B2: refuses an unknown guard state before any change or backup', async () => {
    const plan = await planHostBackfill(db);
    await db.storedImageFile.delete({ where: { key: '' } });
    try {
      const before = await snapshot();
      await expect(applyHostBackfill(db, plan, file, image)).rejects.toThrow(/guard/i);
      expect(await snapshot()).toEqual(before);
      expect(existsSync(file)).toBe(false);
    } finally {
      await db.storedImageFile.create({ data: { key: '' } });
    }
  });

  it('AC-9: rolls back earlier fields if a locale changes during HEAD', async () => {
    const plan = await planHostBackfill(db);
    const head = vi.fn(image).mockImplementationOnce(async () => {
      await db.listHistoryItem.update({
        where: { id: 'i' },
        data: { localizedImages: { ...localizedImages, es: 'other' } },
      });
      return image();
    });
    const before = await snapshot();
    await expect(applyHostBackfill(db, plan, file, head)).rejects.toThrow(
      /changed.*list_history_items.localizedImages.es/i
    );
    expect(await snapshot()).toEqual({
      ...before,
      list_history_items: [
        {
          row: {
            ...(before.list_history_items as { row: object }[])[0].row,
            localizedImages: { ...localizedImages, es: 'other' },
          },
        },
      ],
    });
  });

  it('rejects missing, in-repository or used backup paths and stale reverts', async () => {
    const plan = await planHostBackfill(db);
    expect(cli('--apply').status).toBe(1);
    await expect(applyHostBackfill(db, plan, 'tracked.json', image)).rejects.toThrow(/outside/);
    await applyHostBackfill(db, plan, file, image);
    await expect(applyHostBackfill(db, await planHostBackfill(db), file, image)).rejects.toThrow();
    await db.category.update({ where: { id: 'c' }, data: { imageUrl: 'newer' } });
    const before = await snapshot();
    expect(cli('--revert', file).status).toBe(1);
    expect(await snapshot()).toEqual(before);
  });
});
