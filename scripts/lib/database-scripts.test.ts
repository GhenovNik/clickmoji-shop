// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspect } from 'node:util';
import { pathToFileURL } from 'node:url';
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// AGE-2098, INV-2: the text of an error of Prisma, its adapter or pg can quote a row, and so the
// address of a personal picture. Every script here runs from start to end with a fake client that
// refuses one step or two. No database is opened.

// `run` waits up to ten seconds for the end of a script, so a test needs more than the usual five.
vi.setConfig({ testTimeout: 30_000 });

const MARKER = 'synthetic-text-of-a-row';
const OUT = mkdtempSync(join(tmpdir(), 'database-scripts-'));
afterAll(() => rmSync(OUT, { recursive: true, force: true }));

type Step = 'adapter' | 'client' | 'query' | 'disconnect';
const world = vi.hoisted(() => ({
  products: [] as { id: string; name: string; nameEn: string }[],
  writes: [] as string[],
  refuses: [] as string[],
  /** Thrown by a step that refuses. */
  failure: (() => undefined) as () => unknown,
  created: 0,
  disconnected: 0,
}));

const refuse = (step: Step) => {
  if (world.refuses.includes(step)) throw world.failure();
};

vi.mock('dotenv/config', () => ({}));
// Its rules about folders depend on the machine, and scripts/lib/inventory-export.test.ts checks them.
vi.mock('./inventory-export', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  prepareExportTarget: () => undefined,
  writeExportNoOverwrite: () => undefined,
}));
vi.mock('uploadthing/server', () => ({
  UTApi: class {
    listFiles = async () => ({ files: [], hasMore: false });
  },
}));
vi.mock('@prisma/adapter-pg', () => ({
  PrismaPg: class {
    constructor() {
      refuse('adapter');
    }
  },
}));
vi.mock('@prisma/client', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  class PrismaClient {
    constructor() {
      refuse('client');
      world.created += 1;
      const query = async () => {
        refuse('query');
        return [];
      };
      return new Proxy(this, {
        get: (_target, name) => {
          if (name === 'then') return undefined;
          if (name === '$disconnect') {
            return async () => {
              world.disconnected += 1;
              refuse('disconnect');
            };
          }
          if (String(name).startsWith('$')) return query;
          if (name === 'product' && world.products.length) {
            return {
              findMany: async () => world.products,
              deleteMany: async () => world.writes.push('deleteMany'),
              count: query,
            };
          }
          return new Proxy({}, { get: () => query });
        },
      });
    }
  }
  return { ...original, PrismaClient };
});

/** Known to Prisma, with the marker in every part of it. */
function knownError() {
  const error = new Prisma.PrismaClientKnownRequestError(MARKER, {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: [MARKER], driverAdapterError: { message: MARKER } },
  });
  error.cause = new Error(MARKER);
  return error;
}
/** pg throws a plain `Error` too: "Connection terminated unexpectedly". Its class says nothing. */
const plainError = () => new Error(MARKER);

const SCRIPTS: { file: string; args?: string[]; what: string }[] = [
  { file: 'prisma/seed.ts', what: 'Error seeding database' },
  { file: 'scripts/catalog-cleanup.ts', what: 'Catalogue cleanup failed' },
  { file: 'scripts/check-item-indexes.ts', what: 'Item indexes' },
  { file: 'scripts/db-categories.ts', args: ['fix-categories'], what: 'DB categories error' },
  { file: 'scripts/db-files.ts', args: ['cleanup-unused-images'], what: 'DB files error' },
  { file: 'scripts/db-lists.ts', args: ['check-lists'], what: 'DB lists error' },
  {
    file: 'scripts/db-products.ts',
    args: ['remove-duplicate-products'],
    what: 'DB products error',
  },
  { file: 'scripts/db-users.ts', args: ['check-db'], what: 'DB users error' },
  {
    file: 'scripts/emoji-import.ts',
    args: ['--check-catalog', '--dir', join(OUT, 'in'), '--out', join(OUT, 'preview')],
    what: 'Emoji import failed',
  },
  { file: 'scripts/emoji-legacy-ru-locales.ts', what: 'emoji-legacy-ru-locales failed' },
  { file: 'scripts/guest-cleanup.ts', what: 'Guest cleanup failed' },
  { file: 'scripts/localized-pictures-backfill.ts', what: 'localized-pictures-backfill failed' },
  { file: 'scripts/uploadthing-host-backfill.ts', what: 'uploadthing-host-backfill failed' },
];

const PLAN = join(OUT, 'plan.json');
writeFileSync(
  PLAN,
  JSON.stringify({
    repairs: [
      {
        target: 'category',
        name: 'Dairy',
        expectedImageUrl: `https://utfs.io/f/${'o'.repeat(40)}`,
        expectedIsCustom: false,
        newImageUrl: `https://3kv5vvupx6.ufs.sh/f/${'k'.repeat(40)}`,
      },
    ],
  })
);
/** They end by themselves, with a tag of their own, and are not changed (AGE-2098). */
const OWN_ENDING: { file: string; args?: string[]; exit?: number }[] = [
  { file: 'scripts/audit-catalog-images.ts' },
  { file: 'scripts/catalog-inventory.ts', args: ['--out', join(OUT, 'inventory.json')] },
  { file: 'scripts/check-own-variants.ts', args: ['--drained-at', '2026-12-25T10:00:00Z'] },
  { file: 'scripts/image-locale-cells.ts', args: ['audit'], exit: 2 },
  { file: 'scripts/repair-catalog-images.ts', args: ['--plan', PLAN] },
  { file: 'scripts/report-missing-pictures.ts' },
  { file: 'scripts/report-spanish-names.ts' },
];

let written: { method: string; text: string }[];
const all = () => written.map(({ text }) => text).join('\n');
const errors = () => written.filter(({ method }) => method === 'error').map(({ text }) => text);

/** Imports the script as `tsx <file> <args>` starts it, and waits for its end. */
async function run(file: string, args: string[] = []) {
  const path = resolve(file);
  const { argv, exitCode } = process;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  // Vitest would fail the run on an unhandled rejection. Here it is a finding of the test.
  const others = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onUnhandled);
  vi.resetModules();
  try {
    process.argv = ['node', path, ...args];
    process.exitCode = undefined;
    let crash: unknown[] = [];
    try {
      await import(/* @vite-ignore */ pathToFileURL(path).href);
    } catch (error) {
      crash = [error];
    }
    const ended = () => process.exitCode !== undefined || crash.length + unhandled.length > 0;
    // The one case without a failure sets no code: it ends with the disconnection.
    await vi.waitFor(() => expect(ended() || world.disconnected > 0).toBe(true), 10_000);
    // Then nothing of it is left in the queues.
    for (let turn = 0; turn < 20; turn += 1) await new Promise((next) => setTimeout(next, 1));
    return { code: process.exitCode, raw: [...crash, ...unhandled] };
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    for (const listener of others) process.on('unhandledRejection', listener);
    process.argv = argv;
    process.exitCode = exitCode;
  }
}

beforeEach(() => {
  world.products = [];
  world.writes = [];
  Object.assign(world, { refuses: [], failure: knownError, created: 0, disconnected: 0 });
  written = [];
  vi.stubEnv('DATABASE_URL', 'postgresql://nobody@127.0.0.1:1/none');
  vi.stubEnv('UPLOADTHING_TOKEN', 'synthetic');
  vi.stubGlobal('fetch', async () => {
    throw new Error('no network in this test');
  });
  for (const method of Object.keys(console) as (keyof Console)[]) {
    if (typeof console[method] !== 'function' || method === ('Console' as string)) continue;
    vi.spyOn(console, method as 'error').mockImplementation((...parts: unknown[]) => {
      written.push({ method, text: inspect(parts, { depth: Infinity, showHidden: true }) });
    });
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((text) => {
      written.push({ method: 'write', text: String(text) });
      return true;
    });
  }
  // The scripts used to end with it. The run goes on, as it would after a listener.
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    process.exitCode = code ?? process.exitCode;
    return undefined as never;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('reports name matches but never deletes products, even without a dry-run flag', async () => {
  world.products = [
    { id: 'one', name: 'Чай', nameEn: 'Tea' },
    { id: 'two', name: 'Чай', nameEn: 'Chai' },
    { id: 'three', name: 'Напиток', nameEn: 'Tea' },
  ];
  const { code, raw } = await run('scripts/db-products.ts', ['remove-duplicate-products']);
  expect(raw).toEqual([]);
  expect(code ?? 0).toBe(0);
  expect(world.writes).toEqual([]);
  expect(all()).toContain('Чай');
  expect(all()).toContain('Tea');
  expect(all()).toContain('Deletion by name is disabled');
});

const REFUSALS: [string, Step[]][] = [
  ['the adapter', ['adapter']],
  ['the client', ['client']],
  ['the query', ['query']],
  ['the disconnection', ['disconnect']],
  ['the query and the disconnection', ['query', 'disconnect']],
];

describe.each(SCRIPTS)('$file', ({ file, args, what }) => {
  describe.each([
    ['an error of Prisma', knownError, 'P2002'],
    ['a plain error of the driver', plainError, "errorName: 'Error'"],
  ] as const)('%s', (_name, failure, sign) => {
    it.each(REFUSALS)('refused by %s: no text, exit code 1', async (_step, refuses) => {
      Object.assign(world, { refuses, failure });
      const { code, raw } = await run(file, args);

      expect(all()).not.toContain(MARKER);
      expect(raw).toEqual([]);
      expect(code).toBe(1);
      // Whatever was opened is closed, once.
      expect(world.disconnected).toBe(world.created);
      // Every refusal is named. A refused disconnection does not take the place of the query.
      if (file !== 'scripts/check-item-indexes.ts' && file !== 'scripts/db-categories.ts') {
        expect(errors().filter((line) => line.includes(sign))).toHaveLength(refuses.length);
      }
      expect(errors().join('\n')).toContain(what);
    });
  });

  it('tells the operator that the address of the database is not set', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const { code, raw } = await run(file, args);
    expect(raw).toEqual([]);
    expect(code).toBe(1);
    expect(errors().join('\n')).toMatch(
      /DATABASE_URL is not set|check database access|needs DATABASE_URL/
    );
    expect(world.created).toBe(0);
  });
});

describe.each(OWN_ENDING)('$file', ({ file, args, exit = 1 }) => {
  it.each(REFUSALS)('refused by %s: only the code', async (_step, refuses) => {
    Object.assign(world, { refuses });
    const { code, raw } = await run(file, args);
    expect(all()).not.toContain(MARKER);
    expect(raw).toEqual([]);
    expect(code).toBe(exit);
    expect(errors().join('\n')).toMatch(/P2002|DATABASE_READ_FAILED/);
    expect(world.disconnected).toBe(world.created);
  });

  it.each(REFUSALS)('refused by %s with a plain error: no text', async (_step, refuses) => {
    Object.assign(world, { refuses, failure: plainError });
    const { code, raw } = await run(file, args);
    expect(all()).not.toContain(MARKER);
    expect(raw).toEqual([]);
    expect(code).toBe(exit);
  });
});

describe('scripts/guest-cleanup.ts', () => {
  const file = 'scripts/guest-cleanup.ts';

  it.each([
    ['--days', 'Unknown argument: --days'],
    ['--inactive-days', 'Missing value for --inactive-days'],
    ['--inactive-days=no', 'Invalid guest inactive days threshold: "no"'],
    ['postgresql://user:secret@127.0.0.1/db', 'Unknown argument: [redacted-database-url]'],
  ])('explains the argument %s in words and opens nothing', async (argument, text) => {
    const { code } = await run(file, [argument]);
    expect(code).toBe(1);
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toContain(`'Guest cleanup failed:'`);
    expect(errors()[0]).toContain(text);
    expect(world.created).toBe(0);
  });

  it('prints the same line of JSON and closes the client', async () => {
    const { code } = await run(file, ['--inactive-days', '45']);
    expect(code).toBeUndefined();
    const [line, ...rest] = written.filter(({ method }) => method === 'log');
    expect(rest).toEqual([]);
    expect(line.text).toMatch(
      /"action":"guest-cleanup","dryRun":false,"inactiveDays":45,"cutoff":"[^"]+","matchedCount":0,"deletedCount":0,"refusedCount":0\}/
    );
    expect(world.disconnected).toBe(1);
  });
});
