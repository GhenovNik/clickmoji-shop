// @vitest-environment node
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OBJECT_ONLY_LINE } from '../../src/lib/prompts/emoji-generation';
import {
  batchMarkdown,
  main as historicalMain,
  textPrompt,
  universalPrompt,
  type BatchKind,
  type Candidate,
  type PlannedBatch,
} from '../emoji-batches';
import { main as queueMain, queueMarkdown } from '../emoji-queue';
import { main as refreshMain } from '../emoji-refresh-batches';
import { main as usMain } from '../emoji-us-batches';
import {
  nextRefreshRegistry,
  planRefreshBatches,
  type RefreshRegistry,
} from './emoji-refresh-batches';
import {
  batchFingerprint,
  changedUsBatches,
  entryOf,
  nextUsRegistry,
  sheetFingerprint,
  withIssuedWording,
} from './emoji-us-batches';
import { STAGED_WRITE_ENV } from './staged-write';

// AGE-2098: products have no faces. A sheet already issued keeps its text and its number; every new
// sheet carries OBJECT_ONLY_LINE once.

const lines = (text: string) => text.split(OBJECT_ONLY_LINE).length - 1;

const items = (...names: string[]): Candidate[] =>
  names.map((name) => ({ category: 'Фрукты', name, nameEn: `${name}-en`, action: 'create' }));
const sheet = (id: string, kind: BatchKind, ...names: string[]): PlannedBatch => ({
  id,
  kind,
  items: items(...names),
});

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the prompts of the batch scripts', () => {
  it.each([
    ['universal', universalPrompt],
    ['text', textPrompt],
  ] as const)('a new %s sheet has the line exactly once', (kind, prompt) => {
    expect(lines(prompt(items('Яблоко')))).toBe(1);
    expect(lines(prompt(items('Яблоко'), undefined, true))).toBe(0);
    expect(lines(batchMarkdown(sheet('batch-200', kind, 'Яблоко')))).toBe(1);
  });

  it.each([
    ['queue-011', 'universal', 0],
    ['queue-012', 'universal', 1],
    ['queue-text-006', 'text', 0],
    ['queue-text-007', 'text', 1],
  ] as const)('the queue sheet %s has the line %i time(s)', (id, kind, count) => {
    const cells = items('Яблоко').map((item) => ({
      ...item,
      target: 'product' as const,
      action: 'update-image' as const,
    }));
    expect(lines(queueMarkdown({ id, kind, items: cells }))).toBe(count);
  });
});

describe.each(['universal', 'text'] as const)('a US %s sheet', (kind) => {
  const planned = sheet('batch-015', kind, 'Яблоко', 'Груша');
  const issuedAs = (former: boolean) => ({
    issued: [{ batch: planned.id, fingerprint: sheetFingerprint(kind, planned.items, former) }],
  });

  it('keeps the wording it was issued with', () => {
    const [issued] = withIssuedWording([planned], issuedAs(true));
    expect(lines(batchMarkdown(issued!))).toBe(0);
    expect(changedUsBatches([], [issued!], issuedAs(true))).toEqual([]);
  });

  it('gets the line when its ID is new, and keeps both after it is recorded', () => {
    const first = withIssuedWording([planned], { issued: [] });
    expect(lines(batchMarkdown(first[0]!))).toBe(1);
    const registry = nextUsRegistry({ issued: [] }, first);
    expect(registry).toEqual(issuedAs(false));
    const again = withIssuedWording([planned], registry);
    expect(lines(batchMarkdown(again[0]!))).toBe(1);
    expect(changedUsBatches([entryOf(first[0]!)], again, registry)).toEqual([]);
  });

  it.each([true, false])('is refused with changed cells (issued former: %s)', (former) => {
    const changed = sheet('batch-015', kind, 'Яблоко', 'Слива');
    const next = withIssuedWording([changed], issuedAs(former));
    expect(changedUsBatches([], next, issuedAs(former))).toEqual(['batch-015']);
  });

  it('is refused with a wording that is neither the former nor the new one', () => {
    const other = { issued: [{ batch: 'batch-015', fingerprint: 'another-wording' }] };
    const next = withIssuedWording([planned], other);
    expect(changedUsBatches([entryOf(planned)], next, other)).toEqual(['batch-015']);
  });
});

describe('a refresh sheet', () => {
  const products = [
    { category: 'Фрукты', name: 'Яблоко', nameEn: 'Apple' },
    { category: 'Фрукты', name: 'Молоко', nameEn: 'Milk' },
  ];
  const options = { textNames: new Set(['молоко']), hints: new Map(), reserved: [] };
  const replan = (registry: RefreshRegistry, previous: PlannedBatch[], list = products) =>
    planRefreshBatches(list, {
      ...options,
      previous: previous.map(entryOf),
      issued: registry.issued.map((entry) => entry.batch),
      issuedFingerprints: new Map(registry.issued.map((e) => [e.batch, e.fingerprint])),
    });
  const empty: RefreshRegistry = { schema_version: 1, issued: [] };

  it('issued before the line keeps its ID and its text', () => {
    const before = planRefreshBatches(products, options);
    const registry: RefreshRegistry = {
      schema_version: 1,
      issued: before.map((b) => ({
        batch: b.id,
        fingerprint: batchFingerprint(b.kind, b.items, true),
      })),
    };
    const after = replan(registry, before);
    expect(after.map((b) => [b.id, lines(batchMarkdown(b))])).toEqual([
      ['batch-101', 0],
      ['text-101', 0],
    ]);
    expect(nextRefreshRegistry(registry, after)).toEqual(registry);
  });

  it('new has the line, and planning again keeps the IDs', () => {
    const first = planRefreshBatches(products, options);
    const registry = nextRefreshRegistry(empty, first);
    const again = replan(registry, first);
    for (const plan of [first, again]) {
      expect(plan.map((b) => [b.id, lines(batchMarkdown(b))])).toEqual([
        ['batch-101', 1],
        ['text-101', 1],
      ]);
    }
    expect(nextRefreshRegistry(registry, again)).toEqual(registry);
  });

  it('with changed cells takes a new ID and the line', () => {
    const before = planRefreshBatches(products, options);
    const registry: RefreshRegistry = {
      schema_version: 1,
      issued: before.map((b) => ({
        batch: b.id,
        fingerprint: batchFingerprint(b.kind, b.items, true),
      })),
    };
    const after = replan(registry, before, [
      { category: 'Фрукты', name: 'Груша', nameEn: 'Pear' },
      products[1]!,
    ]);
    expect(after.map((b) => [b.id, lines(batchMarkdown(b))])).toEqual([
      ['batch-102', 1],
      ['text-101', 0],
    ]);
  });
});

describe('the committed sheets', () => {
  const DOCS = 'docs/emoji-batches';
  // Everything that the generators write.
  const OUTPUT = ['batches', 'queue', 'manifest.json', 'queue-manifest.json', 'refresh-ids.json'];
  const filesOf = (dir: string) =>
    OUTPUT.flatMap((name) =>
      name.endsWith('.json')
        ? [name]
        : readdirSync(join(dir, name))
            .sort()
            .map((file) => `${name}/${file}`)
    );

  it('come out of the generators byte for byte', async () => {
    // Inside the repository, so that Prettier finds its configuration.
    const dir = mkdtempSync(join(process.cwd(), '.emoji-object-only-'));
    dirs.push(dir);
    cpSync(DOCS, dir, { recursive: true });
    // A generator that wrote nothing would leave the copy equal: spoil one file of each first.
    const spoiled = [
      'batches/batch-001.md',
      'batches/batch-015.md',
      'batches/batch-101.md',
      'queue/queue-001.md',
    ];
    for (const file of spoiled) writeFileSync(join(dir, file), 'spoiled');
    vi.stubEnv(STAGED_WRITE_ENV, '1');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await historicalMain(dir);
    expect(await usMain(['--dir', dir, '--previous', join(DOCS, 'manifest.json')])).toBe(0);
    expect(await refreshMain(['--dir', dir, '--previous', join(DOCS, 'manifest.json')])).toBe(0);
    await queueMain(dir);

    expect(filesOf(dir)).toEqual(filesOf(DOCS));
    const different = filesOf(DOCS).filter(
      (file) => !readFileSync(join(dir, file)).equals(readFileSync(join(DOCS, file)))
    );
    expect(different).toEqual([]);
  }, 60_000);
});
