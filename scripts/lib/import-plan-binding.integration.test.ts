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
import { applyBoundCells, buildImportPlan, plannedCell, sha256 } from './import-plan-binding';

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
    mkdirSync(join(work, 'docs/emoji-batches'), { recursive: true });
    mkdirSync(join(work, 'sheets'));
    writeFileSync(
      join(work, 'docs/emoji-batches/manifest.json'),
      JSON.stringify([
        { batch: 'batch-721', kind: 'universal', file: 'batch-721.png', cells: CELLS },
      ])
    );
    writeFileSync(join(work, 'docs/emoji-batches/queue-manifest.json'), '[]');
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
    expect(plan.cells.map((c: { action: unknown }) => c.action)).toEqual(
      CELLS.map(() => ({ kind: 'create', categoryId: SECTION.id }))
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

  describe('bound apply with the real cell writer', () => {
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
    const approved = () =>
      buildImportPlan(
        plans().map((plan) => plannedCell(plan, new Map(), undefined)),
        [{ path: 'batch-721.png', sha256: 'a'.repeat(64) }]
      );

    it('the unchanged plan creates every product with its uploaded picture', async () => {
      const upload = vi.fn(
        async (_image: Buffer, name: string) => `https://u.test/${encodeURIComponent(name)}.webp`
      );
      const results = await applyBoundCells({
        prisma: db,
        plans: plans(),
        expected: approved(),
        upload,
      });
      expect(results.map((r) => r.product)).toEqual(['created', 'created', 'created']);
      expect(upload).toHaveBeenCalledTimes(3);
      const rows = await db.product.findMany({ orderBy: { name: 'asc' } });
      expect(rows.map((r) => [r.name, r.categoryId, r.isGlobal])).toEqual(
        CELLS.map((c) => [c.name, SECTION.id, true])
      );
      expect(await db.emojiLibraryItem.count()).toBe(3);
    });

    it('a same-named product that appeared after the importer check: create is not turned into link, 0 uploads, 0 writes', async () => {
      const expected = approved();
      const existing = await db.product.create({
        data: { name: 'Автотовар 1', nameEn: 'Car item 1', emoji: '🚗', categoryId: SECTION.id },
      });
      const upload = vi.fn(async () => 'https://u.test/x.webp');
      await expect(
        applyBoundCells({ prisma: db, plans: plans(), expected, upload })
      ).rejects.toThrow(/batch-721#1: action differs from the approved plan/);
      expect(upload).not.toHaveBeenCalled();
      expect(await counts()).toEqual({ products: 1, library: 0 });
      const untouched = await db.product.findUniqueOrThrow({ where: { id: existing.id } });
      expect(untouched.imageUrl).toBeNull();
    });

    it('a library record that appeared under a reference: refused before its upload', async () => {
      const expected = approved();
      await db.emojiLibraryItem.create({
        data: {
          sourceRef: 'batch-721#1',
          imageUrl: 'https://u.test/other.webp',
          name: 'Другое',
          source: 'batch',
        },
      });
      const upload = vi.fn(async () => 'https://u.test/x.webp');
      await expect(
        applyBoundCells({ prisma: db, plans: plans(), expected, upload })
      ).rejects.toThrow(/batch-721#1: stored differs/);
      expect(upload).not.toHaveBeenCalled();
      expect(await counts()).toEqual({ products: 0, library: 1 });
    });
  });
});
