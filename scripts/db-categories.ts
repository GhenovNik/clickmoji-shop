import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { OperatorError } from '../src/lib/operator-error';
import { createPrismaPgAdapter } from '../src/lib/prisma-adapter';
import { closeDatabase } from './lib/database-script';
import {
  applySections,
  describePlan,
  PlanChangedError,
  previewSections,
  SectionConflictError,
  type CategorySectionDefinition,
} from './lib/category-sections';
import {
  applyRun,
  confirmRun,
  previewRun,
  previewToShow,
  targetIdOf,
  type SectionRunDeps,
} from './lib/category-sections-run';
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
  | 'fix-categories'
  | 'add-new-categories'
  | 'add-age-2039-categories'
  | 'age-2039-confirm'
  | 'age-2039-backup-receipt';

const commands: Command[] = [
  'fix-categories',
  'add-new-categories',
  'add-age-2039-categories',
  'age-2039-confirm',
  'age-2039-backup-receipt',
];

/**
 * AGE-2039: sections for the 84 AGE-1465 products that fit no existing category. A plan places them,
 * in this order, right after the highest existing order (max + 1 … max + 4; 20–23 on the verified
 * catalog copy, whose highest order is 19). Icons are Unicode emoji like most current sections.
 * `nameEs` is not written by this command (INV-2 in AGE-2039): the `nameEs` column stays empty and
 * `src/i18n/catalog-es.json` holds the same translations for the shop.
 */
export const AGE_2039_CATEGORIES: readonly CategorySectionDefinition[] = [
  { name: 'Автотовары', nameEn: 'Automotive', nameEs: 'Automotriz', emoji: '🚗' },
  { name: 'Сад и двор', nameEn: 'Garden & Yard', nameEs: 'Jardín y patio', emoji: '🪴' },
  {
    name: 'Праздники',
    nameEn: 'Holidays & Parties',
    nameEs: 'Fiestas y celebraciones',
    emoji: '🎉',
  },
  { name: 'Спорт и фитнес', nameEn: 'Sports & Fitness', nameEs: 'Deportes y fitness', emoji: '🏋️' },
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
  console.log('add-age-2039-categories --target local-copy|production --run DIR [--apply]');
  console.log('  [--batches-root DIR]: preview (writes DIR/categories-preview.json) or apply the');
  console.log('  approved plan of DIR; age-2039-confirm --run DIR records the operator YES first.');
  console.log('  The address is read from AGE2039_DATABASE_URL only. For production use');
  console.log(
    '  scripts/age-2039-categories.sh: hidden input, rollback backup, preview, YES, write.'
  );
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
  const totalProducts = await db().product.count({ where: { familyId: null } });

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

/** Identity of a local copy: host or socket, port and database, never credentials. */
function localIdentity(url: URL): string {
  return `local:${url.searchParams.get('host') ?? url.hostname}:${url.port}${url.pathname}`;
}

async function addAge2039Categories(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string' },
      apply: { type: 'boolean', default: false },
      preflight: { type: 'boolean', default: false },
      run: { type: 'string' },
      'batches-root': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  // The address is taken from the environment once and removed, so no child process inherits it.
  const url = process.env.AGE2039_DATABASE_URL;
  delete process.env.AGE2039_DATABASE_URL;
  const target = values.target;

  let targetId: string;
  const deps: SectionRunDeps = {
    preview: () => previewSections(client!, AGE_2039_CATEGORIES),
    apply: (approvedPlanHash) => applySections(client!, AGE_2039_CATEGORIES, approvedPlanHash),
  };
  if (target === 'local-copy') {
    if (!isLocalCopyUrl(url)) {
      throw new OperatorGuardError('local-copy accepts only a loopback or Unix socket address.');
    }
    targetId = targetIdOf(localIdentity(new URL(url!)));
  } else if (target === 'production') {
    const remote = parseRemoteDatabaseUrl(url);
    if (!remote) {
      throw new OperatorGuardError(
        'Local, malformed or unsupported database address refused. Nothing was written.'
      );
    }
    targetId = targetIdOf(`${remote.endpoint}:${remote.port}/${remote.database}`);
    const batchesRoot = resolve(values['batches-root'] ?? BATCHES_ROOT);
    deps.priorWaves = () => verifyPriorWaves(batchesRoot);
    deps.rollback = (runDir) => verifyRollback(runDir);
    deps.targetMatchesBackup = () =>
      sameRemoteTarget(remote, parseRemoteDatabaseUrl(backupRoleUrl()));
    if (values.preflight) {
      if (values.apply) throw new CliUsageError('--preflight cannot be combined with --apply.');
      deps.priorWaves();
      if (!deps.targetMatchesBackup()) {
        throw new OperatorGuardError(
          'The address does not match the endpoint and database of the verified backup role.'
        );
      }
      console.log(
        'Preflight ok: remote address, prior waves confirmed, backup role target matches.'
      );
      return;
    }
  } else {
    throw new CliUsageError('--target must be local-copy or production.');
  }
  if (!values.run) throw new CliUsageError('add-age-2039-categories needs --run DIR.');
  const ctx = { target, targetId, runDir: resolve(values.run) } as const;

  client = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
  if (!values.apply) {
    const { plan } = await previewRun(ctx, deps);
    describePlan(plan).forEach((line) => console.log(line));
    if (plan.conflicts) {
      throw new OperatorGuardError('The plan has conflicts; nothing can be confirmed or written.');
    }
    return;
  }
  const { result } = await applyRun(ctx, deps);
  describePlan(result.plan).forEach((line) => console.log(line));
  console.log(
    `Written in one transaction: created ${result.created}, unchanged ${result.plan.unchanged}.`
  );
}

/** Shows the preview of a run and records the operator's YES for exactly that plan. */
async function age2039Confirm(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { run: { type: 'string' } },
    strict: true,
    allowPositionals: false,
  });
  if (!values.run) throw new CliUsageError('age-2039-confirm needs --run DIR.');
  // The bytes shown here are the bytes the YES signs; the file is not read again to decide that.
  const { bytes, record: preview } = previewToShow(values.run);
  for (const s of preview.sections ?? []) {
    console.error(
      `${s.status} ${s.emoji} ${s.name} / ${s.nameEn} / ${s.nameEs} · order ${s.order}`
    );
  }
  console.error(`Plan hash: ${preview.planHash}`);
  process.stderr.write('Type YES to approve exactly this plan: ');
  const answer = await new Promise<string>((resolveAnswer) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      text += chunk;
      if (text.includes('\n')) {
        process.stdin.pause();
        resolveAnswer(text.split('\n')[0]);
      }
    });
    process.stdin.on('end', () => resolveAnswer(text));
  });
  confirmRun(values.run, answer, bytes);
  console.log('Approved.');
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
  } else if (command === 'age-2039-confirm') {
    await age2039Confirm(process.argv.slice(3));
  } else if (command === 'age-2039-backup-receipt') {
    age2039BackupReceipt(process.argv.slice(3));
  }
}

// Messages of guard and usage errors are written for the operator and carry no address or secret.
// Anything else is reduced to its class name: a driver message can echo connection settings.
function failureMessage(error: unknown): string {
  if (error instanceof OperatorGuardError || error instanceof CliUsageError) return error.message;
  if (
    error instanceof SectionConflictError ||
    error instanceof PlanChangedError ||
    error instanceof OperatorError
  ) {
    return error.message;
  }
  return `unexpected ${error instanceof Error ? error.name : 'non-error'} (details withheld)`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((error) => {
      console.error(`DB categories error: ${failureMessage(error)}`);
      process.exitCode =
        error instanceof OperatorGuardError || error instanceof CliUsageError ? 2 : 1;
    })
    .finally(() => closeDatabase('DB categories error:', client));
}
