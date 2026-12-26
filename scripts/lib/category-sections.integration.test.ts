// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaPgAdapter } from '../../src/lib/prisma-adapter';
import { AGE_2039_CATEGORIES } from '../db-categories';
import {
  applySections,
  PlanChangedError,
  previewSections,
  SectionConflictError,
} from './category-sections';

// Run only through npm run test:category-sections-postgres: it creates and removes its own Docker DB.
let url = process.env.INTEGRATION_DATABASE_URL;
const REPO_ROOT = process.cwd();
const TSX_CLI = resolve(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
const CLI = resolve(REPO_ROOT, 'scripts/db-categories.ts');

// The sections of the verified catalog copy (orders 1..19, five with their own picture).
const CATALOG: [string, string, string, string | null][] = [
  ['Овощи', 'Vegetables', '🥬', null],
  ['Фрукты', 'Fruits', '🍎', null],
  ['Молочные продукты', 'Dairy', '🥛', null],
  ['Хлеб и выпечка', 'Bread & Bakery', '🍞', null],
  ['Мясо и мясные продукты', 'Meat', '🥩', null],
  ['Консервы и готовая еда', 'Canned & Ready Food', '🥫', null],
  ['Напитки', 'Beverages', '📦', 'https://pictures.test/drinks.webp'],
  ['Бытовая химия', 'Household Chemicals', '🧴', null],
  ['Товары для дома', 'Home Goods', '🧻', null],
  ['Аптека', 'Pharmacy', '💊', null],
  ['Косметика', 'Cosmetics', '💄', null],
  ['Сладости', 'Sweets', '🍭', null],
  ['Крупы и макароны', 'Grains & Pasta', '🌾', 'https://pictures.test/grains.webp'],
  ['Орехи и Сухофрукты', 'Nuts & Dried Fruits', '📦', 'https://pictures.test/nuts.webp'],
  ['Масла и соусы', 'Oils & Sauces', '📦', 'https://pictures.test/oils.webp'],
  ['Замороженные продукты', 'Frozen', '🧊', null],
  ['Рыба и морепродукты', 'Fish & Seafood', '📦', 'https://pictures.test/fish.webp'],
  ['Детское питание', 'Baby Food', '🍼', null],
  ['Корм для животных', 'Pet Food', '🐾', null],
];

function runCli(command: string, args: string[], input?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, AGE2039_DATABASE_URL: url };
  delete env.DATABASE_URL;
  return spawnSync(process.execPath, [TSX_CLI, CLI, command, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: input ?? '',
  });
}

const local = (run: string, ...extra: string[]) =>
  runCli('add-age-2039-categories', ['--target', 'local-copy', '--run', run, ...extra]);
const confirm = (run: string, answer = 'YES\n') =>
  runCli('age-2039-confirm', ['--run', run], answer);

describe.skipIf(!url)('AGE-2039 category sections on disposable PostgreSQL', () => {
  let db: PrismaClient;
  let out: string;

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/category_sections_test') {
      throw new Error('This destructive fixture requires the Docker test runner database');
    }
    url = await createDatabase(url);
    db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  beforeEach(async () => {
    out = mkdtempSync(join(tmpdir(), 'age-2039-sections-'));
    await db.$executeRawUnsafe(
      'TRUNCATE TABLE list_history_items, list_histories, lists, product_variants, products, categories, users, emoji_library_items RESTART IDENTITY CASCADE'
    );
    for (const [index, [name, nameEn, emoji, imageUrl]] of CATALOG.entries()) {
      await db.category.create({
        data: {
          id: `cat-${index + 1}`,
          name,
          nameEn,
          emoji,
          order: index + 1,
          imageUrl,
          isCustom: imageUrl !== null,
        },
      });
    }
    await db.product.create({
      data: { id: 'p1', name: 'Помидор', nameEn: 'Tomato', emoji: '🍅', categoryId: 'cat-1' },
    });
    return () => rmSync(out, { recursive: true, force: true });
  });

  const snapshot = () => db.category.findMany({ orderBy: { order: 'asc' } });

  const approved = async () => (await previewSections(db, AGE_2039_CATEGORIES)).planHash;
  const newRun = (name: string) => {
    const run = join(out, name);
    mkdirSync(run);
    return run;
  };
  const read = (run: string, file: string) => JSON.parse(readFileSync(join(run, file), 'utf8'));

  it('AC-1: creates the four sections after the highest order and leaves the others untouched', async () => {
    const before = await snapshot();
    const result = await applySections(db, AGE_2039_CATEGORIES, await approved());
    expect(result).toMatchObject({ created: 4, readback: true });

    const after = await snapshot();
    expect(after.slice(0, 19)).toEqual(before);
    expect(
      after.slice(19).map(({ name, nameEn, emoji, order, isCustom, imageUrl }) => ({
        name,
        nameEn,
        emoji,
        order,
        isCustom,
        imageUrl,
      }))
    ).toEqual(
      AGE_2039_CATEGORIES.map(({ name, nameEn, emoji }, index) => ({
        name,
        nameEn,
        emoji,
        order: 20 + index,
        isCustom: false,
        imageUrl: null,
      }))
    );
    expect(await db.product.count()).toBe(1);
  });

  it('AC-1: with another highest order the sections go to max + 1 … max + 4', async () => {
    await db.category.update({ where: { id: 'cat-19' }, data: { order: 57 } });
    await applySections(db, AGE_2039_CATEGORIES, await approved());
    expect((await snapshot()).slice(19).map((row) => row.order)).toEqual([58, 59, 60, 61]);
  });

  it('AC-2: a second run changes nothing', async () => {
    await applySections(db, AGE_2039_CATEGORIES, await approved());
    const before = await snapshot();
    const again = await applySections(db, AGE_2039_CATEGORIES, await approved());
    expect(again).toMatchObject({ created: 0, readback: true, plan: { unchanged: 4, create: 0 } });
    expect(await snapshot()).toEqual(before);
  });

  it('AC-2: a name taken by another section stops the write and leaves the database as it was', async () => {
    await db.category.create({
      data: { name: 'Праздники', nameEn: 'Holidays', emoji: '🎈', order: 30 },
    });
    const before = await snapshot();
    await expect(applySections(db, AGE_2039_CATEGORIES, await approved())).rejects.toBeInstanceOf(
      SectionConflictError
    );
    expect(await snapshot()).toEqual(before);
  });

  it('AC-2: an English name taken by another section stops the write', async () => {
    await db.category.create({
      data: { name: 'Спорт', nameEn: 'Sports & Fitness', emoji: '⚽', order: 40 },
    });
    const before = await snapshot();
    await expect(applySections(db, AGE_2039_CATEGORIES, await approved())).rejects.toBeInstanceOf(
      SectionConflictError
    );
    expect(await snapshot()).toEqual(before);
  });

  it('a catalog change after the preview stops the write: a new preview is required', async () => {
    const hash = await approved();
    await db.category.create({ data: { name: 'Новое', nameEn: 'New', emoji: '🆕', order: 20 } });
    const before = await snapshot();
    await expect(applySections(db, AGE_2039_CATEGORIES, hash)).rejects.toBeInstanceOf(
      PlanChangedError
    );
    expect(await snapshot()).toEqual(before);
  });

  it('AC-3: preview plans the four sections and writes nothing', async () => {
    const before = await snapshot();
    const plan = await previewSections(db, AGE_2039_CATEGORIES);
    expect(plan).toMatchObject({ create: 4, unchanged: 0, conflicts: 0, maxOtherOrder: 19 });
    expect(await snapshot()).toEqual(before);
  });

  it('CLI on a local copy: preview, YES and apply write once; a rerun needs its own run', async () => {
    const before = await snapshot();
    const run = newRun('run-1');
    const preview = local(run);
    expect(preview.status, preview.stderr).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(read(run, 'categories-preview.json')).toMatchObject({ result: 'ok', create: 4 });

    // Without the confirmation the apply refuses and writes nothing.
    const early = local(run, '--apply');
    expect(early.status).toBe(2);
    expect(early.stderr).toContain('not confirmed');
    expect(await snapshot()).toEqual(before);

    expect(confirm(run, 'no\n').status).toBe(2);
    const yes = confirm(run);
    expect(yes.status, yes.stderr).toBe(0);
    const apply = local(run, '--apply');
    expect(apply.status, apply.stderr).toBe(0);
    const report = read(run, 'categories-report.json');
    expect(report).toMatchObject({ result: 'ok', created: 4, conflicts: 0, readback: true });
    expect(report.sections.map((s: { nameEs: string }) => s.nameEs)).toEqual(
      AGE_2039_CATEGORIES.map((definition) => definition.nameEs)
    );
    const written = await snapshot();
    expect(written).toHaveLength(23);
    expect(local(run, '--apply').stderr).toContain('already applied');

    const rerun = newRun('run-2');
    expect(local(rerun).status).toBe(0);
    expect(confirm(rerun).status).toBe(0);
    expect(local(rerun, '--apply').status).toBe(0);
    expect(read(rerun, 'categories-report.json')).toMatchObject({ created: 0, unchanged: 4 });
    expect(await snapshot()).toEqual(written);
  });

  it('CLI on a local copy: a catalog change after YES refuses, reports and writes nothing', async () => {
    const run = newRun('run-changed');
    expect(local(run).status).toBe(0);
    expect(confirm(run).status).toBe(0);
    await db.category.create({ data: { name: 'Новое', nameEn: 'New', emoji: '🆕', order: 20 } });
    const before = await snapshot();
    const apply = local(run, '--apply');
    expect(apply.status).toBe(2);
    expect(read(run, 'categories-report.json')).toMatchObject({
      result: 'plan-changed',
      created: 0,
    });
    expect(await snapshot()).toEqual(before);
  });

  it('CLI on a local copy: a conflicting plan cannot be confirmed or applied', async () => {
    await db.category.create({
      data: { name: 'Праздники', nameEn: 'Holidays', emoji: '🎈', order: 30 },
    });
    const before = await snapshot();
    const run = newRun('run-conflict');
    expect(local(run).status).toBe(2);
    expect(read(run, 'categories-preview.json')).toMatchObject({ result: 'conflict' });
    expect(confirm(run).status).toBe(2);
    expect(local(run, '--apply').status).toBe(2);
    expect(await snapshot()).toEqual(before);
  });
});
