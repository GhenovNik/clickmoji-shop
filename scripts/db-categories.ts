import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import {
  applySections,
  describePlan,
  previewSections,
  SectionConflictError,
  sectionsForReport,
  type CategorySectionDefinition,
} from './lib/category-sections';
import {
  createBackupReceipt,
  isLocalCopyUrl,
  OperatorGuardError,
  parseRemoteDatabaseUrl,
  pinRollback,
  sameRemoteTarget,
  verifyPriorWaves,
  verifyRollback,
} from './lib/category-sections-operator';

// Created on first use, so importing the definitions below never needs DATABASE_URL.
let client: PrismaClient | undefined;
const db = () => (client ??= new PrismaClient({ adapter: createPrismaPgAdapter() }));

type Command =
  'fix-categories' | 'add-new-categories' | 'add-age-2039-categories' | 'age-2039-backup-receipt';

const commands: Command[] = [
  'fix-categories',
  'add-new-categories',
  'add-age-2039-categories',
  'age-2039-backup-receipt',
];

/**
 * AGE-2039: sections for the 84 AGE-1465 products that fit no existing category. The orders follow
 * the verified catalog copy (highest order 19). Icons are Unicode emoji like most current sections.
 * `nameEs` is not stored in the database: the schema has no Spanish column (see INV-2 in AGE-2039).
 */
export const AGE_2039_CATEGORIES: readonly CategorySectionDefinition[] = [
  { name: 'Автотовары', nameEn: 'Automotive', nameEs: 'Automotriz', emoji: '🚗', order: 20 },
  {
    name: 'Сад и двор',
    nameEn: 'Garden & Yard',
    nameEs: 'Jardín y patio',
    emoji: '🪴',
    order: 21,
  },
  {
    name: 'Праздники',
    nameEn: 'Holidays & Parties',
    nameEs: 'Fiestas y celebraciones',
    emoji: '🎉',
    order: 22,
  },
  {
    name: 'Спорт и фитнес',
    nameEn: 'Sports & Fitness',
    nameEs: 'Deportes y fitness',
    emoji: '🏋️',
    order: 23,
  },
];

const newCategories = [
  {
    name: 'Крупы и макароны',
    nameEn: 'Grains & Pasta',
    emoji: '🌾',
    order: 13,
    products: [
      { name: 'Гречка', nameEn: 'Buckwheat', emoji: '🌾' },
      { name: 'Рис', nameEn: 'Rice', emoji: '🍚' },
      { name: 'Овсянка', nameEn: 'Oatmeal', emoji: '🥣' },
      { name: 'Макароны', nameEn: 'Pasta', emoji: '🍝' },
      { name: 'Спагетти', nameEn: 'Spaghetti', emoji: '🍝' },
      { name: 'Мука', nameEn: 'Flour', emoji: '🌾' },
      { name: 'Перловка', nameEn: 'Pearl Barley', emoji: '🌾' },
      { name: 'Пшено', nameEn: 'Millet', emoji: '🌾' },
    ],
  },
  {
    name: 'Орехи и сухофрукты',
    nameEn: 'Nuts & Dried Fruits',
    emoji: '🥜',
    order: 14,
    products: [
      { name: 'Арахис', nameEn: 'Peanuts', emoji: '🥜' },
      { name: 'Миндаль', nameEn: 'Almonds', emoji: '🌰' },
      { name: 'Грецкий орех', nameEn: 'Walnuts', emoji: '🌰' },
      { name: 'Кешью', nameEn: 'Cashews', emoji: '🥜' },
      { name: 'Изюм', nameEn: 'Raisins', emoji: '🍇' },
      { name: 'Курага', nameEn: 'Dried Apricots', emoji: '🍑' },
      { name: 'Чернослив', nameEn: 'Prunes', emoji: '🫐' },
      { name: 'Финики', nameEn: 'Dates', emoji: '🌴' },
    ],
  },
  {
    name: 'Масла и соусы',
    nameEn: 'Oils & Sauces',
    emoji: '🫗',
    order: 15,
    products: [
      { name: 'Подсолнечное масло', nameEn: 'Sunflower Oil', emoji: '🫗' },
      { name: 'Оливковое масло', nameEn: 'Olive Oil', emoji: '🫒' },
      { name: 'Кетчуп', nameEn: 'Ketchup', emoji: '🍅' },
      { name: 'Майонез', nameEn: 'Mayonnaise', emoji: '🥚' },
      { name: 'Горчица', nameEn: 'Mustard', emoji: '🌭' },
      { name: 'Соевый соус', nameEn: 'Soy Sauce', emoji: '🍶' },
      { name: 'Уксус', nameEn: 'Vinegar', emoji: '🫗' },
      { name: 'Томатная паста', nameEn: 'Tomato Paste', emoji: '🍅' },
    ],
  },
  {
    name: 'Замороженные продукты',
    nameEn: 'Frozen',
    emoji: '🧊',
    order: 16,
    products: [
      { name: 'Пельмени', nameEn: 'Dumplings', emoji: '🥟' },
      { name: 'Вареники', nameEn: 'Vareniki', emoji: '🥟' },
      { name: 'Замороженные овощи', nameEn: 'Frozen Vegetables', emoji: '🥦' },
      { name: 'Замороженные ягоды', nameEn: 'Frozen Berries', emoji: '🫐' },
      { name: 'Пицца замороженная', nameEn: 'Frozen Pizza', emoji: '🍕' },
      { name: 'Мороженое', nameEn: 'Ice Cream', emoji: '🍦' },
    ],
  },
  {
    name: 'Рыба и морепродукты',
    nameEn: 'Fish & Seafood',
    emoji: '🐟',
    order: 17,
    products: [
      { name: 'Лосось', nameEn: 'Salmon', emoji: '🐟' },
      { name: 'Тунец', nameEn: 'Tuna', emoji: '🐟' },
      { name: 'Сельдь', nameEn: 'Herring', emoji: '🐟' },
      { name: 'Креветки', nameEn: 'Shrimp', emoji: '🍤' },
      { name: 'Кальмар', nameEn: 'Squid', emoji: '🦑' },
      { name: 'Мидии', nameEn: 'Mussels', emoji: '🦪' },
      { name: 'Краб', nameEn: 'Crab', emoji: '🦀' },
      { name: 'Икра', nameEn: 'Caviar', emoji: '🥚' },
    ],
  },
  {
    name: 'Детское питание',
    nameEn: 'Baby Food',
    emoji: '🍼',
    order: 18,
    products: [
      { name: 'Детская смесь', nameEn: 'Baby Formula', emoji: '🍼' },
      { name: 'Детское пюре', nameEn: 'Baby Puree', emoji: '🥫' },
      { name: 'Детская каша', nameEn: 'Baby Cereal', emoji: '🥣' },
      { name: 'Детское печенье', nameEn: 'Baby Cookies', emoji: '🍪' },
      { name: 'Детский сок', nameEn: 'Baby Juice', emoji: '🧃' },
    ],
  },
  {
    name: 'Корм для животных',
    nameEn: 'Pet Food',
    emoji: '🐾',
    order: 19,
    products: [
      { name: 'Корм для кошек', nameEn: 'Cat Food', emoji: '🐱' },
      { name: 'Корм для собак', nameEn: 'Dog Food', emoji: '🐶' },
      { name: 'Лакомства для кошек', nameEn: 'Cat Treats', emoji: '🐱' },
      { name: 'Лакомства для собак', nameEn: 'Dog Treats', emoji: '🐶' },
      { name: 'Наполнитель для туалета', nameEn: 'Cat Litter', emoji: '🐾' },
    ],
  },
];

const usage = () => {
  console.log('Usage:');
  console.log('  npx tsx scripts/db-categories.ts <command>');
  console.log('');
  console.log('Available commands:');
  commands.forEach((command) => console.log(`  - ${command}`));
  console.log('');
  console.log('add-age-2039-categories --target local-copy|production [--apply] [--run DIR]');
  console.log('  [--report FILE] [--batches-root DIR]: preview (default) or write the AGE-2039');
  console.log('  sections. The address is read from AGE2039_DATABASE_URL only. For production use');
  console.log('  scripts/age-2039-categories.sh: it asks for the address with hidden input and');
  console.log('  takes the rollback backup first.');
};

async function fixCategories() {
  console.log('🔧 Fixing categories - setting isCustom based on imageUrl...\n');

  const customResult = await db().category.updateMany({
    where: { imageUrl: { not: null } },
    data: { isCustom: true },
  });

  console.log(`✅ Set isCustom=true for ${customResult.count} categories with images`);

  const standardResult = await db().category.updateMany({
    where: { imageUrl: null },
    data: { isCustom: false },
  });

  console.log(`✅ Set isCustom=false for ${standardResult.count} standard emoji categories\n`);

  const categories = await db().category.findMany({
    select: { id: true, name: true, emoji: true, isCustom: true, imageUrl: true },
    orderBy: { order: 'asc' },
  });

  console.log('📋 Current categories:');
  categories.forEach((cat) => {
    console.log(
      `  ${cat.emoji} ${cat.name} - isCustom: ${cat.isCustom}, imageUrl: ${cat.imageUrl || 'none'}`
    );
  });
}

async function addNewCategories() {
  console.log('📦 Adding new categories...\n');

  for (const categoryData of newCategories) {
    const { products, ...categoryInfo } = categoryData;

    const existing = await db().category.findFirst({
      where: {
        OR: [{ nameEn: categoryInfo.nameEn }, { name: categoryInfo.name }],
      },
    });

    if (existing) {
      console.log(`⏭️  Skipping ${categoryInfo.emoji} ${categoryInfo.name} - already exists`);
      continue;
    }

    const category = await db().category.create({
      data: {
        ...categoryInfo,
        products: {
          create: products.map((product) => ({
            ...product,
            isCustom: false,
          })),
        },
      },
    });

    console.log(`✅ Created ${category.emoji} ${category.name} with ${products.length} products`);
  }

  const totalCategories = await db().category.count();
  const totalProducts = await db().product.count();

  console.log('\n🎉 Done!');
  console.log(`📊 Total categories: ${totalCategories}`);
  console.log(`📊 Total products: ${totalProducts}`);
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const BATCHES_ROOT = join(homedir(), 'Projects/clickmoji-batches');
const MAIN_CHECKOUT = join(homedir(), 'Projects/clickmoji-shop');
const BACKUP_STATUS_FILE = join(homedir(), 'Library/Logs/clickmoji-backup/status.tsv');

/** The read-only backup role's address, from the same Keychain item the scheduled backup uses. */
function backupRoleUrl(): string | undefined {
  const result = spawnSync(
    '/usr/bin/security',
    [
      'find-generic-password',
      '-s',
      'clickmoji-backup-readonly',
      '-a',
      'clickmoji',
      '-w',
      join(homedir(), 'Library/Keychains/login.keychain-db'),
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      env: { HOME: homedir(), PATH: '/usr/bin:/bin' } as unknown as NodeJS.ProcessEnv,
    }
  );
  return result.status === 0 ? result.stdout.replace(/\r?\n$/, '') : undefined;
}

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

async function addAge2039Categories(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string' },
      apply: { type: 'boolean', default: false },
      preflight: { type: 'boolean', default: false },
      run: { type: 'string' },
      report: { type: 'string' },
      'batches-root': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  // The address is taken from the environment once and removed, so no child process inherits it.
  const url = process.env.AGE2039_DATABASE_URL;
  delete process.env.AGE2039_DATABASE_URL;
  const target = values.target;
  const mode = values.apply ? 'apply' : 'preview';
  const header: Record<string, unknown> = { target, mode };

  if (target === 'local-copy') {
    if (!isLocalCopyUrl(url)) {
      throw new OperatorGuardError('local-copy accepts only a loopback or Unix socket address.');
    }
  } else if (target === 'production') {
    const remote = parseRemoteDatabaseUrl(url);
    if (!remote) {
      throw new OperatorGuardError(
        'Local, malformed or unsupported database address refused. Nothing was written.'
      );
    }
    header.priorWaves = verifyPriorWaves(resolve(values['batches-root'] ?? BATCHES_ROOT));
    if (!values.preflight) {
      if (!values.run)
        throw new CliUsageError('production needs --run DIR with the rollback copy.');
      header.rollback = verifyRollback(resolve(values.run));
    }
    if (!sameRemoteTarget(remote, parseRemoteDatabaseUrl(backupRoleUrl()))) {
      throw new OperatorGuardError(
        'The address does not match the endpoint and database of the verified backup role.'
      );
    }
    if (values.preflight) {
      if (values.apply) throw new CliUsageError('--preflight cannot be combined with --apply.');
      console.log(
        'Preflight ok: remote address, prior waves confirmed, backup role target matches.'
      );
      return;
    }
  } else {
    throw new CliUsageError('--target must be local-copy or production.');
  }

  const reportPath = values.run
    ? join(
        resolve(values.run),
        mode === 'apply' ? 'categories-report.json' : 'categories-preview.json'
      )
    : values.report && resolve(values.report);

  client = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  if (mode === 'preview') {
    const plan = await previewSections(client, AGE_2039_CATEGORIES);
    describePlan(plan).forEach((line) => console.log(line));
    const report = {
      ...header,
      result: plan.conflicts ? 'conflict' : 'ok',
      create: plan.create,
      unchanged: plan.unchanged,
      conflicts: plan.conflicts,
      written: false,
      sections: sectionsForReport(plan),
    };
    if (reportPath) writeJson(reportPath, report);
    if (plan.conflicts) process.exitCode = 1;
    return;
  }

  try {
    const result = await applySections(client, AGE_2039_CATEGORIES);
    describePlan(result.plan).forEach((line) => console.log(line));
    const report = {
      ...header,
      result: 'ok',
      created: result.created,
      unchanged: result.plan.unchanged,
      conflicts: 0,
      readback: result.readback,
      sections: sectionsForReport(result.plan),
    };
    if (reportPath) writeJson(reportPath, report);
    console.log(
      `Written in one transaction: created ${result.created}, unchanged ${result.plan.unchanged}.`
    );
  } catch (error) {
    if (error instanceof SectionConflictError) {
      describePlan(error.plan).forEach((line) => console.error(line));
      if (reportPath) {
        writeJson(reportPath, {
          ...header,
          result: 'conflict',
          created: 0,
          conflicts: error.plan.conflicts,
          readback: false,
          sections: sectionsForReport(error.plan),
        });
      }
      throw new OperatorGuardError('Conflicts found; the transaction was rolled back.');
    }
    if (reportPath) {
      writeJson(reportPath, { ...header, result: 'FAILED', created: null, readback: false });
    }
    throw error;
  }
}

/** Accepts the fresh scheduled backup started by the wrapper and pins it into `run/rollback/`. */
function age2039BackupReceipt(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { run: { type: 'string' } },
    strict: true,
    allowPositionals: false,
  });
  if (!values.run) throw new CliUsageError('age-2039-backup-receipt needs --run DIR.');
  const run = resolve(values.run);
  const receipt = createBackupReceipt({
    statusFile: BACKUP_STATUS_FILE,
    backupsDir: join(MAIN_CHECKOUT, 'backups'),
    offset: Number.parseInt(readFileSync(join(run, 'backup-offset.txt'), 'utf8'), 10),
    start: new Date(readFileSync(join(run, 'backup-start.txt'), 'utf8').trim()),
    receiptPath: join(run, 'backup-receipt.json'),
  });
  console.log(pinRollback(run, receipt));
}

async function main() {
  const command = process.argv[2] as Command | undefined;

  if (!command || !commands.includes(command)) {
    usage();
    process.exit(command ? 1 : 0);
  }

  if (command === 'fix-categories') {
    await fixCategories();
  } else if (command === 'add-new-categories') {
    await addNewCategories();
  } else if (command === 'add-age-2039-categories') {
    await addAge2039Categories(process.argv.slice(3));
  } else if (command === 'age-2039-backup-receipt') {
    age2039BackupReceipt(process.argv.slice(3));
  }
}

// Messages of guard and usage errors are written for the operator and carry no address or secret.
// Anything else is reduced to its class name: a driver message can echo connection settings.
function failureMessage(error: unknown): string {
  if (error instanceof OperatorGuardError || error instanceof CliUsageError) return error.message;
  if (error instanceof SectionConflictError) return error.message;
  return `unexpected ${error instanceof Error ? error.name : 'non-error'} (details withheld)`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((error) => {
      console.error(`DB categories error: ${failureMessage(error)}`);
      process.exitCode =
        error instanceof OperatorGuardError || error instanceof CliUsageError ? 2 : 1;
    })
    .finally(async () => {
      await client?.$disconnect();
    });
}
