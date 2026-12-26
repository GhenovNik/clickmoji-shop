// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import type { CellPlan } from '../../src/lib/services/emoji-batch-import';
import {
  applyBoundCells,
  buildImportPlan,
  createdDeviations,
  loadCreateState,
  plannedCell,
  sha256,
  type ImportPlan,
} from './import-plan-binding';

// Run only through npm run test:category-sections-postgres: it creates and removes its own Docker DB.
// The real planner, the real cell writer and the real importer CLI (catalogue check mode, so nothing
// is uploaded); the uploader of the bound apply is a counting substitute.
const url = process.env.INTEGRATION_DATABASE_URL;
const REPO_ROOT = process.cwd();
const TSX_CLI = resolve(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
const IMPORTER = resolve(REPO_ROOT, 'scripts/emoji-import.ts');
const STYLE_REFS = resolve(REPO_ROOT, 'docs/emoji-batches/style-refs');
const SECTION = { id: 'sec-auto', name: 'Автотовары', nameEn: 'Automotive', emoji: '🚗' };
const CELLS = [1, 2, 3].map((cell) => ({
  cell,
  name: `Автотовар ${cell}`,
  nameEn: `Car item ${cell}`,
  nameEs: `Artículo ${cell}`,
  category: SECTION.name,
  action: 'create' as const,
}));

async function sheet(seed: number) {
  const tiles = [0, 1, 2].map((i) => ({
    input: {
      create: {
        width: 200,
        height: 200,
        channels: 4 as const,
        background: { r: 40 * i + seed, g: 120, b: 200 - 30 * i, alpha: 1 },
      },
    },
    left: 30 + 256 * i,
    top: 30,
  }));
  return sharp({
    create: {
      width: 768,
      height: 768,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  })
    .composite(tiles)
    .png()
    .toBuffer();
}

describe.skipIf(!url)('AGE-2039 approved emoji import plan on disposable PostgreSQL', () => {
  let db: PrismaClient;
  let work: string;

  beforeAll(() => {
    const parsed = new URL(url!);
    if (parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/category_sections_test') {
      throw new Error('This destructive fixture requires the Docker test runner database');
    }
    db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  beforeEach(async () => {
    work = mkdtempSync(join(tmpdir(), 'age-2039-import-'));
    mkdirSync(join(work, 'docs/emoji-batches/age-1919'), { recursive: true });
    mkdirSync(join(work, 'sheets'));
    writeFileSync(
      join(work, 'docs/emoji-batches/manifest.json'),
      JSON.stringify([
        { batch: 'batch-721', kind: 'universal', file: 'batch-721.png', cells: CELLS },
      ])
    );
    writeFileSync(join(work, 'docs/emoji-batches/queue-manifest.json'), '[]');
    writeFileSync(join(work, 'docs/emoji-batches/age-1919/manifest.json'), '[]');
    writeFileSync(join(work, 'sheets/batch-721.png'), await sheet(0));
    await db.$executeRawUnsafe(
      'TRUNCATE TABLE list_history_items, list_histories, lists, product_variants, products, categories, users, emoji_library_items RESTART IDENTITY CASCADE'
    );
    await db.category.create({ data: { ...SECTION, order: 20 } });
    return () => rmSync(work, { recursive: true, force: true });
  });

  function importer(out: string, ...extra: string[]) {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url };
    delete env.UPLOADTHING_TOKEN;
    // The importer runs from a scratch folder (its manifests are read from the working directory);
    // its imports still resolve through the repository's TypeScript paths.
    env.TSX_TSCONFIG_PATH = resolve(REPO_ROOT, 'tsconfig.json');
    return spawnSync(
      process.execPath,
      [
        TSX_CLI,
        IMPORTER,
        '--dir',
        join(work, 'sheets'),
        '--batch',
        'batch-721',
        '--out',
        join(work, out),
        '--style-refs',
        STYLE_REFS,
        '--check-catalog',
        ...extra,
      ],
      { cwd: work, env, encoding: 'utf8' }
    );
  }

  async function approve() {
    const planFile = join(work, 'import-plan.json');
    const run = importer('preview', '--plan-out', planFile);
    expect(run.status, run.stderr).toBe(0);
    const bytes = readFileSync(planFile);
    return { planFile, sha: sha256(bytes), plan: JSON.parse(bytes.toString('utf8')) };
  }

  const counts = async () => ({
    products: await db.product.count(),
    library: await db.emojiLibraryItem.count(),
  });

  it('the preview writes the exact plan: three creates in the section and the sheet hash', async () => {
    const { plan } = await approve();
    expect(
      plan.cells.map((c: { action: { kind: string; payload: { product: unknown } } }) => [
        c.action.kind,
        c.action.payload.product,
      ])
    ).toEqual(
      CELLS.map((c) => [
        'create',
        {
          name: c.name,
          nameEn: c.nameEn,
          nameEs: c.nameEs,
          imageTextLocale: 'none',
          emoji: SECTION.emoji,
          categoryId: SECTION.id,
          isGlobal: true,
          isCustom: true,
          imageUrl: '@upload:ru',
          imageUrlEn: null,
          localizedImages: null,
        },
      ])
    );
    expect(plan.files).toEqual([
      { path: 'batch-721.png', sha256: sha256(readFileSync(join(work, 'sheets/batch-721.png'))) },
    ]);
  });

  it('the unchanged approved plan passes the check', async () => {
    const { planFile, sha, plan } = await approve();
    const run = importer('check', '--expected-plan', planFile, '--expected-plan-sha256', sha);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain(`Plan matches the approved one: ${plan.planHash}`);
  });

  it('a same-named product that appeared after the approval stops the run: 0 uploads, 0 writes', async () => {
    const { planFile, sha } = await approve();
    await db.product.create({
      data: { name: 'Автотовар 2', nameEn: 'Car item 2', emoji: '🚗', categoryId: SECTION.id },
    });
    const before = await counts();
    const run = importer('check', '--expected-plan', planFile, '--expected-plan-sha256', sha);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('batch-721#2: action changed');
    expect(await counts()).toEqual(before);
  });

  it('a sheet changed after the approval is refused before its bytes are used', async () => {
    const { planFile, sha } = await approve();
    writeFileSync(join(work, 'sheets/batch-721.png'), await sheet(7));
    const run = importer('check', '--expected-plan', planFile, '--expected-plan-sha256', sha);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('batch-721.png: content changed after the approval');
    expect(await counts()).toEqual({ products: 0, library: 0 });
  });

  it('a single-cell picture added after the approval is refused', async () => {
    const { planFile, sha } = await approve();
    writeFileSync(join(work, 'sheets/batch-721-3.png'), await sheet(3));
    const run = importer('check', '--expected-plan', planFile, '--expected-plan-sha256', sha);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('batch-721-3.png: not in the approved plan');
  });

  it('a plan file that is not the approved bytes is refused before anything is read', async () => {
    const { planFile } = await approve();
    const run = importer(
      'check',
      '--expected-plan',
      planFile,
      '--expected-plan-sha256',
      'f'.repeat(64)
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('not the approved one');
  });

  it('without the new flags the catalogue check is unchanged', async () => {
    const run = importer('plain');
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).not.toContain('Plan');
    expect(run.stdout).toContain(
      'Целей: 3; найдено в каталоге: 0; ненайденных: 0; неоднозначных: 0.'
    );
  });

  describe('bound apply: the approved-create rule under the lock, on the real catalogue', () => {
    const plans = (): CellPlan[] =>
      CELLS.map((cell) => ({
        ref: `batch-721#${cell.cell}`,
        batch: 'batch-721',
        batchKind: 'universal',
        cell,
        images: { ru: Buffer.from(`webp ${cell.cell}`) },
        stored: {},
        product: { kind: 'create', categoryId: SECTION.id, categoryEmoji: SECTION.emoji },
      }));
    const refs = CELLS.flatMap((c) => [`batch-721#${c.cell}`, `batch-721#${c.cell}:en`]);
    // The approval: the plan built from the catalogue as the preview reads it.
    const approve = async () => {
      const state = await loadCreateState(db, refs);
      return buildImportPlan(
        plans().map((plan) => plannedCell(plan, new Map(), undefined, state)),
        [{ path: 'batch-721.png', sha256: 'a'.repeat(64) }]
      );
    };
    const payloadOf = (plan: ImportPlan, i: number) => {
      const action = plan.cells[i].action;
      if (action.kind !== 'create') throw new Error('not a create');
      return action.payload;
    };
    const uploader = () =>
      vi.fn(
        async (_image: Buffer, name: string) => `https://u.test/${encodeURIComponent(name)}.webp`
      );

    it('the unchanged plan creates every product with exactly its payload, and the readback holds', async () => {
      const expected = await approve();
      const upload = uploader();
      const results = await applyBoundCells({ prisma: db, plans: plans(), expected, upload });
      expect(results.map((r) => r.product)).toEqual(['created', 'created', 'created']);
      expect(upload).toHaveBeenCalledTimes(3);
      const rows = await db.product.findMany({ orderBy: { name: 'asc' } });
      expect(
        rows.map((r) => [r.name, r.nameEn, r.emoji, r.categoryId, r.isGlobal, r.isCustom])
      ).toEqual(CELLS.map((c) => [c.name, c.nameEn, SECTION.emoji, SECTION.id, true, true]));
      expect(await db.emojiLibraryItem.count()).toBe(3);
      for (const [i, cell] of expected.cells.entries()) {
        expect(await createdDeviations(db, cell.ref, payloadOf(expected, i))).toEqual([]);
      }
    });

    it('readback: a stored field that differs from the approved payload is a deviation', async () => {
      const expected = await approve();
      await applyBoundCells({ prisma: db, plans: plans(), expected, upload: uploader() });
      await db.product.updateMany({
        where: { name: 'Автотовар 2' },
        data: { emoji: '🚙', nameEs: null },
      });
      await db.productVariant.create({
        data: {
          name: 'Car item 3',
          nameEn: 'Car item 3',
          emoji: '🚗',
          product: {
            connect: {
              id: (await db.product.findFirstOrThrow({ where: { name: 'Автотовар 1' } })).id,
            },
          },
        },
      });
      expect(await createdDeviations(db, 'batch-721#1', payloadOf(expected, 0))).toEqual([]);
      expect(await createdDeviations(db, 'batch-721#2', payloadOf(expected, 1))).toEqual([
        'batch-721#2: product nameEs differs',
        'batch-721#2: product emoji differs',
      ]);
      expect(await createdDeviations(db, 'batch-721#3', payloadOf(expected, 2))).toEqual([
        'batch-721#3: a variant has the name',
      ]);
    });

    const parent = () =>
      db.product.create({
        data: { name: 'Чехол', nameEn: 'Cover', emoji: '🚗', categoryId: SECTION.id },
      });
    it.each([
      [
        'a product with the Russian name (would have been linked)',
        async () => {
          await db.product.create({
            data: { name: 'Автотовар 1', nameEn: 'Other', emoji: '🚗', categoryId: SECTION.id },
          });
        },
      ],
      [
        'a product with the English name',
        async () => {
          await db.product.create({
            data: {
              name: 'Другой товар',
              nameEn: 'car item 1',
              emoji: '🚗',
              categoryId: SECTION.id,
            },
          });
        },
      ],
      [
        'a variant with the Russian name',
        async () => {
          const p = await parent();
          await db.productVariant.create({
            data: { name: 'Автотовар 1', nameEn: 'Other', emoji: '🚗', productId: p.id },
          });
        },
      ],
      [
        'a variant with the English name',
        async () => {
          const p = await parent();
          await db.productVariant.create({
            data: { name: 'Другое', nameEn: 'Car Item 1', emoji: '🚗', productId: p.id },
          });
        },
      ],
      [
        'a new section icon with the same section id',
        async () => {
          await db.category.update({ where: { id: SECTION.id }, data: { emoji: '🚙' } });
        },
      ],
      [
        'a library record under the reference',
        async () => {
          await db.emojiLibraryItem.create({
            data: {
              sourceRef: 'batch-721#1',
              imageUrl: 'https://u.test/o.webp',
              name: 'Другое',
              source: 'batch',
            },
          });
        },
      ],
    ])('after the approval %s: 0 uploads and 0 writes', async (_label, change) => {
      const expected = await approve();
      await change();
      const before = {
        products: await db.product.findMany({ orderBy: { id: 'asc' } }),
        variants: await db.productVariant.findMany({ orderBy: { id: 'asc' } }),
        library: await db.emojiLibraryItem.findMany({ orderBy: { id: 'asc' } }),
      };
      const upload = uploader();
      await expect(
        applyBoundCells({ prisma: db, plans: plans(), expected, upload })
      ).rejects.toThrow(/batch-721#1: action differs from the approved plan/);
      expect(upload).not.toHaveBeenCalled();
      expect({
        products: await db.product.findMany({ orderBy: { id: 'asc' } }),
        variants: await db.productVariant.findMany({ orderBy: { id: 'asc' } }),
        library: await db.emojiLibraryItem.findMany({ orderBy: { id: 'asc' } }),
      }).toEqual(before);
    });
  });
});
