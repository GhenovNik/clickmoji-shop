// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertUsRangeFree,
  entryOf,
  mergeManifest,
  parseUsCandidates,
  planUsBatches,
  readJsonFile,
  renderBatchMarkdown,
  snapshotFromInput,
  UsPlanError,
  type ManifestEntry,
  type Snapshot,
  type UsCandidatesFile,
} from './emoji-us-batches';
import { parseArgs } from '../emoji-us-batches';

const DOCS = fileURLToPath(new URL('../../docs/emoji-batches/', import.meta.url));
const readRepo = (name: string) => readFileSync(`${DOCS}${name}`, 'utf8');

// Fixture snapshot: a tiny catalogue with one product per name used below.
const SNAPSHOT: Snapshot = {
  categories: [
    {
      name: 'Молочные продукты',
      products: [{ name: 'Кефир', nameEn: 'Kefir' }],
    },
    {
      name: 'Напитки',
      products: [{ name: 'Вода', nameEn: 'Water' }],
    },
  ],
};

function product(
  index: number,
  category = 'Молочные продукты',
  extra: Record<string, unknown> = {}
) {
  return {
    name: `Товар ${index}`,
    nameEn: `Item ${index}`,
    hint: `hint ${index}`,
    category,
    ...extra,
  };
}

// Eighteen universal items (two batches of nine) and nine text items (one batch).
function fixtureFile(overrides: Partial<UsCandidatesFile> = {}): UsCandidatesFile {
  const universal = Array.from({ length: 18 }, (_, i) => product(i + 1, 'Напитки'));
  const text = Array.from({ length: 9 }, (_, i) =>
    product(100 + i + 1, 'Молочные продукты', { text: true })
  );
  return {
    batches: { universal: ['batch-015', 'batch-016'], text: ['text-010'] },
    redo: [],
    categories: [
      { category: 'Напитки', products: universal.map(({ category: _c, ...rest }) => rest) },
      { category: 'Молочные продукты', products: text.map(({ category: _c, ...rest }) => rest) },
    ],
    ...overrides,
  };
}

describe('parseUsCandidates', () => {
  it('accepts the committed candidates file shape', () => {
    const parsed = parseUsCandidates(JSON.parse(readRepo('candidates-us.json')));
    expect(parsed.batches.universal).toEqual([
      'batch-015',
      'batch-016',
      'batch-017',
      'batch-018',
      'batch-019',
      'batch-020',
    ]);
    expect(parsed.batches.text).toEqual(['text-010', 'text-011']);
  });

  it.each([
    ['a short batch id', { batches: { universal: ['batch-15'], text: [] } }],
    ['a text id in the universal ledger', { batches: { universal: ['text-010'], text: [] } }],
    ['duplicate ids', { batches: { universal: ['batch-015', 'batch-015'], text: [] } }],
    [
      'a non-boolean text flag',
      {
        categories: [{ category: 'Напитки', products: [{ name: 'A', nameEn: 'A', text: 'yes' }] }],
      },
    ],
    [
      'a missing English name',
      { categories: [{ category: 'Напитки', products: [{ name: 'A' }] }] },
    ],
  ])('fails closed on %s', (_label, patch) => {
    const raw = { ...fixtureFile(), ...patch };
    expect(() => parseUsCandidates(raw)).toThrow(UsPlanError);
  });
});

describe('snapshotFromInput', () => {
  it('reads the dated snapshot shape', () => {
    expect(snapshotFromInput(SNAPSHOT).categories[0]?.products[0]?.name).toBe('Кефир');
  });

  it('reads a fresh inventory export and counts variants as existing names', () => {
    const inventory = {
      format: 'clickmoji-catalog-inventory',
      version: 1,
      categories: [
        {
          name: 'Напитки',
          products: [
            {
              id: 'p-juice',
              name: 'Сок',
              nameEn: 'Juice',
              variants: [{ name: 'Яблочный сок', nameEn: 'Apple juice' }],
            },
          ],
        },
      ],
    };
    const snapshot = snapshotFromInput(inventory);
    expect(snapshot.categories[0]?.products.map((p) => p.nameEn)).toEqual(['Juice']);
    expect(snapshot.variantNames).toEqual(['Яблочный сок', 'Apple juice']);
  });

  it.each([
    [
      'an unknown inventory version',
      { format: 'clickmoji-catalog-inventory', version: 2, categories: [] },
    ],
    ['an object without categories', { something: true }],
    ['a product without nameEn', { categories: [{ name: 'A', products: [{ name: 'B' }] }] }],
  ])('refuses %s', (_label, raw) => {
    expect(() => snapshotFromInput(raw)).toThrow(UsPlanError);
  });
});

describe('planUsBatches', () => {
  it('preserves a partial issued batch and rejects an invalid partition', () => {
    const file = fixtureFile({
      universalBatchSizes: [5, 9, 4],
      batches: { universal: ['batch-015', 'batch-016', 'batch-017'], text: ['text-010'] },
    });
    expect(
      planUsBatches(file, SNAPSHOT)
        .filter((b) => b.kind === 'universal')
        .map((b) => b.items.length)
    ).toEqual([5, 9, 4]);
    expect(() => planUsBatches({ ...file, universalBatchSizes: [5, 9, 3] }, SNAPSHOT)).toThrow(
      /partition/
    );
    expect(() => parseUsCandidates({ ...file, universalBatchSizes: [5, 9, 0] })).toThrow(
      /universalBatchSizes/
    );
  });
  it('plans nine cells per batch with the ledger IDs and one create per new product', () => {
    const batches = planUsBatches(fixtureFile(), SNAPSHOT);
    expect(batches.map((b) => [b.id, b.kind, b.items.length])).toEqual([
      ['batch-015', 'universal', 9],
      ['batch-016', 'universal', 9],
      ['text-010', 'text', 9],
    ]);
    const names = batches.flatMap((b) => b.items.map((item) => item.name));
    expect(new Set(names).size).toBe(names.length);
    expect(batches.flatMap((b) => b.items.map((item) => item.action))).toEqual(
      Array(27).fill('create')
    );
    for (const id of batches.map((b) => b.id)) expect(id).toMatch(/^(batch|text)-\d{3}$/);
  });

  it('refuses a ledger whose ID count differs from the batch count', () => {
    const file = fixtureFile({ batches: { universal: ['batch-015'], text: ['text-010'] } });
    expect(() => planUsBatches(file, SNAPSHOT)).toThrow(/2 universal batches are needed/);
  });

  it('refuses IDs inside the original plan (batch-014, text-009)', () => {
    const file = fixtureFile({
      batches: { universal: ['batch-014', 'batch-016'], text: ['text-010'] },
    });
    expect(() => planUsBatches(file, SNAPSHOT)).toThrow(/inside the original plan/);
    const textFile = fixtureFile({
      batches: { universal: ['batch-015', 'batch-016'], text: ['text-009'] },
    });
    expect(() => planUsBatches(textFile, SNAPSHOT)).toThrow(/inside the original plan/);
  });

  it('refuses a create whose name the catalogue already has', () => {
    const file = fixtureFile();
    file.categories[0]!.products[0] = { name: 'Вода', nameEn: 'New water', hint: 'x' };
    expect(() => planUsBatches(file, SNAPSHOT)).toThrow(/already in the catalog/);
  });

  it('refuses a create whose English name the catalogue already has (synonym by EN)', () => {
    const file = fixtureFile();
    file.categories[0]!.products[0] = { name: 'Новая вода', nameEn: 'Water', hint: 'x' };
    expect(() => planUsBatches(file, SNAPSHOT)).toThrow(/already in the catalog/);
  });

  it('refuses a redo list even when the caller skips the parser (picture updates belong elsewhere)', () => {
    const file = fixtureFile({
      redo: [{ category: 'Напитки', name: 'Несуществующий', nameEn: 'Missing' } as never],
    });
    expect(() => planUsBatches(file, SNAPSHOT)).toThrow(/redo must be empty/);
  });

  it('refuses a name already planned in candidates.json or the queue', () => {
    expect(() =>
      planUsBatches(fixtureFile(), SNAPSHOT, [
        { source: 'queue-candidates.json', names: ['Товар 3'] },
      ])
    ).toThrow(/already planned in queue-candidates.json/);
  });

  it('refuses a rejected synonym when either side is planned and the other is in the catalogue', () => {
    // Planned side first, catalogue side second.
    expect(() =>
      planUsBatches(fixtureFile({ knownSynonyms: [['Товар 1', 'Кефир']] }), SNAPSHOT)
    ).toThrow(/known synonym of "Кефир"/);
    // Catalogue side first, planned side second: the pair is symmetric.
    expect(() =>
      planUsBatches(fixtureFile({ knownSynonyms: [['Вода', 'Товар 2']] }), SNAPSHOT)
    ).toThrow(/known synonym of "Товар 2"/);
    // Both sides outside the catalogue and the plan: nothing to reject.
    expect(() =>
      planUsBatches(fixtureFile({ knownSynonyms: [['Товар 1', 'Несуществующий']] }), SNAPSHOT)
    ).not.toThrow();
  });

  it('refuses a fresh inventory where a planned product sits under another category', () => {
    // The fixture plans item 101 under Dairy; the catalogue copy is under Beverages.
    const fresh = snapshotFromInput({
      format: 'clickmoji-catalog-inventory',
      version: 1,
      categories: [
        { name: 'Молочные продукты', products: [] },
        {
          name: 'Напитки',
          products: [{ id: 'p-101', name: 'Товар 101', nameEn: 'Item 101', variants: [] }],
        },
      ],
    });
    expect(() => planUsBatches(fixtureFile(), fresh)).toThrow(/not the same product/);
  });
});

describe('entryOf and mergeManifest', () => {
  const existing: ManifestEntry[] = [
    { batch: 'batch-014', kind: 'universal', file: 'batch-014.png', cells: [] },
    { batch: 'batch-015', kind: 'universal', file: 'batch-015.png', cells: [] },
    { batch: 'text-009', kind: 'text', file: 'text-009.png', fileEn: 'text-009-en.png', cells: [] },
  ];

  it('replaces ledger entries in place and keeps other entries untouched', () => {
    const batches = planUsBatches(fixtureFile(), SNAPSHOT);
    const entries = batches.map(entryOf);
    const merged = mergeManifest(existing, entries, ['batch-015', 'batch-016', 'text-010']);
    expect(merged.map((e) => e.batch)).toEqual([
      'batch-014',
      'batch-015',
      'text-009',
      'batch-016',
      'text-010',
    ]);
    expect(merged[0]).toBe(existing[0]);
    expect(merged[1]?.cells.length).toBe(9);
    expect(merged[4]).toMatchObject({ kind: 'text', fileEn: 'text-010-en.png' });
  });

  it('keeps the committed manifest byte-identical when re-serialized', () => {
    const raw = readRepo('manifest.json');
    expect(`${JSON.stringify(JSON.parse(raw), null, 2)}\n`).toBe(raw);
  });

  it('does not add an entry twice when the plan is rebuilt', () => {
    const entries = planUsBatches(fixtureFile(), SNAPSHOT).map(entryOf);
    const once = mergeManifest(existing, entries, ['batch-015', 'batch-016', 'text-010']);
    const twice = mergeManifest(once, entries, ['batch-015', 'batch-016', 'text-010']);
    expect(twice).toEqual(once);
  });
});

describe('renderBatchMarkdown', () => {
  it('writes the universal prompt under ## Промпт and the text prompts in order', async () => {
    const [universal, , text] = planUsBatches(fixtureFile(), SNAPSHOT);
    const uni = await renderBatchMarkdown(universal!);
    expect(uni).toContain('## Промпт');
    expect(uni).not.toContain('## Русская версия');
    expect(uni.match(/```text/g)?.length).toBe(1);
    expect(uni).toContain('«Товар 1»');

    const md = await renderBatchMarkdown(text!);
    const ru = md.indexOf('## Русская версия');
    const en = md.indexOf('## Английская версия (в том же чате)');
    expect(ru).toBeGreaterThan(0);
    expect(en).toBeGreaterThan(ru);
    expect(md.match(/```text/g)?.length).toBe(2);
    expect(md).toContain('text-010-en.png');
  });

  it('formats through the injected formatter without changing the content', async () => {
    const [universal] = planUsBatches(fixtureFile(), SNAPSHOT);
    const plain = await renderBatchMarkdown(universal!);
    const formatted = await renderBatchMarkdown(universal!, (source) => `${source}\n`);
    expect(formatted).toBe(`${plain}\n`);
  });
});

// The prompt contract of the Gemini generator in PR #179 (scripts/emoji-generate-batches.ts,
// parsePrompts). Copied here as a regex on purpose: #179 is not merged in this revision.
const HERMES_PROMPT_RE = /^## ([^\n]+)\s*\n\s*```text\s*\n([\s\S]*?)\n```/gm;

function hermesPrompts(markdown: string, kind: 'universal' | 'text') {
  const sections = [...markdown.matchAll(HERMES_PROMPT_RE)];
  const names =
    kind === 'text' ? ['Русская версия', 'Английская версия (в том же чате)'] : ['Промпт'];
  return names.map((name) => {
    const matches = sections.filter((m) => m[1]!.trim() === name);
    if (matches.length !== 1 || !matches[0]![2]!.trim())
      throw new Error(`Missing or duplicate prompt: ${name}`);
    return matches[0]![2]!;
  });
}

describe('Hermes #179 prompt contract on the committed batches', () => {
  it('gives one Промпт to a universal batch and two prompts to a text batch', () => {
    const universal = hermesPrompts(readRepo('batches/batch-015.md'), 'universal');
    expect(universal).toHaveLength(1);
    expect(universal[0]).toContain('«Чеддер»');
    const text = hermesPrompts(readRepo('batches/text-010.md'), 'text');
    expect(text).toHaveLength(2);
    expect(text[0]).toContain('label «Кленовый сироп»');
    expect(text[1]).toContain('→ "Maple syrup"');
  });

  it('uses only ids that match the #179 pattern and the manifest entries', () => {
    const manifest = JSON.parse(readRepo('manifest.json')) as ManifestEntry[];
    for (const id of ['batch-015', 'batch-016', 'text-010']) {
      expect(id).toMatch(/^(batch|text)-\d{3}$/);
      expect(manifest.find((entry) => entry.batch === id)).toBeDefined();
    }
    const text = manifest.find((entry) => entry.batch === 'text-010');
    expect(text).toMatchObject({ kind: 'text', file: 'text-010.png', fileEn: 'text-010-en.png' });
  });
});

describe('committed US plan', () => {
  it('plans against the dated snapshot and the existing lists without conflicts', () => {
    const file = parseUsCandidates(JSON.parse(readRepo('candidates-us.json')));
    const snapshot = snapshotFromInput(JSON.parse(readRepo('catalog-snapshot-2026-11-25.json')));
    const previous = JSON.parse(readRepo('candidates.json')) as {
      redo: { name: string; nameEn: string }[];
      categories: { products: { name: string; nameEn: string }[] }[];
    };
    const queue = JSON.parse(readRepo('queue-candidates.json')) as {
      items: { name: string; nameEn: string }[];
    };
    const batches = planUsBatches(file, snapshot, [
      {
        source: 'candidates.json',
        names: [...previous.redo, ...previous.categories.flatMap((g) => g.products)].flatMap(
          (p) => [p.name, p.nameEn]
        ),
      },
      { source: 'queue-candidates.json', names: queue.items.flatMap((i) => [i.name, i.nameEn]) },
    ]);
    expect(batches.map((b) => b.id)).toEqual([
      'batch-015',
      'batch-016',
      'batch-017',
      'batch-018',
      'batch-019',
      'batch-020',
      'text-010',
      'text-011',
    ]);
    expect(batches.flatMap((b) => b.items)).toHaveLength(63);
  });
});

// AGE-1465 #20: an exact name and category match to an existing product is not provenance by itself.
describe('US planner provenance (AGE-1465 #20)', () => {
  const existingInventory = () =>
    snapshotFromInput({
      format: 'clickmoji-catalog-inventory',
      version: 1,
      categories: [
        { name: 'Молочные продукты', products: [] },
        {
          name: 'Напитки',
          products: [{ id: 'p-1', name: 'Товар 1', nameEn: 'Item 1', variants: [] }],
        },
      ],
    });

  it('refuses an exact match to an existing product without its ID in adoptProductIds', () => {
    expect(() => planUsBatches(fixtureFile(), existingInventory())).toThrow(
      /without a recorded provenance/
    );
  });

  it('plans the update only after the operator adopts that product ID', () => {
    const batches = planUsBatches(fixtureFile({ adoptProductIds: ['p-1'] }), existingInventory());
    const item = batches.flatMap((b) => b.items).find((i) => i.name === 'Товар 1');
    expect(item).toMatchObject({ action: 'update-image', productId: 'p-1', refresh: true });
  });

  it('does not adopt a different product ID than the one that matched', () => {
    expect(() =>
      planUsBatches(fixtureFile({ adoptProductIds: ['p-999'] }), existingInventory())
    ).toThrow(/without a recorded provenance/);
  });

  it('refuses a duplicate or empty adoptProductIds entry at parse time', () => {
    const raw = JSON.parse(JSON.stringify(fixtureFile())) as Record<string, unknown>;
    expect(() => parseUsCandidates({ ...raw, adoptProductIds: ['p-1', 'p-1'] })).toThrow(
      UsPlanError
    );
    expect(() => parseUsCandidates({ ...raw, adoptProductIds: [''] })).toThrow(UsPlanError);
  });
});

describe('parseArgs', () => {
  it('accepts --dry-run, --dir and --snapshot', () => {
    expect(parseArgs(['--dry-run', '--dir', 'x', '--snapshot', 'y.json'])).toEqual({
      dryRun: true,
      dir: 'x',
      snapshot: 'y.json',
    });
  });

  it.each([[['--unknown']], [['--dir']], [['--snapshot', '--dry-run']]])('refuses %j', (args) => {
    expect(() => parseArgs(args)).toThrow(UsPlanError);
  });
});

// Defects found in review (AGE-1465): each test pins one closing condition.
describe('US planner review fixes (AGE-1465)', () => {
  const raw = () => JSON.parse(JSON.stringify(fixtureFile())) as Record<string, unknown>;

  it('refuses a non-empty redo: the US expansion only creates products', () => {
    const input = { ...raw(), redo: [{ name: 'Кефир', nameEn: 'Kefir' }] };
    expect(() => parseUsCandidates(input)).toThrow(/redo must be empty/);
  });

  it('refuses a ledger ID inside the picture refresh range (batch-101 and text-101)', () => {
    expect(() =>
      planUsBatches(
        fixtureFile({ batches: { universal: ['batch-015', 'batch-101'], text: ['text-010'] } }),
        SNAPSHOT
      )
    ).toThrow(/refresh range/);
    expect(() =>
      planUsBatches(
        fixtureFile({ batches: { universal: ['batch-015', 'batch-016'], text: ['text-101'] } }),
        SNAPSHOT
      )
    ).toThrow(/refresh range/);
  });

  it('turns the planner Error of an unknown category into a message the CLI prints', () => {
    const file = fixtureFile();
    file.categories[0]!.category = 'Неизвестная категория';
    expect(() => planUsBatches(file, SNAPSHOT)).toThrow(UsPlanError);
    expect(() => planUsBatches(file, SNAPSHOT)).toThrow(/Unknown category/);
  });

  it('refuses a known synonym whose other side is already planned in another plan', () => {
    const file = fixtureFile({
      knownSynonyms: [['Бейгл', 'Бублик']],
      categories: [
        { category: 'Напитки', products: [{ name: 'Бейгл', nameEn: 'Bagel' }] },
        { category: 'Молочные продукты', products: [] },
      ],
      batches: { universal: ['batch-015'], text: [] },
    });
    // The other plan's queue holds the other spelling: not in the catalogue, but already planned.
    expect(() =>
      planUsBatches(file, SNAPSHOT, [{ source: 'queue-candidates.json', names: ['Бублик'] }])
    ).toThrow(/synonym/);
  });

  it('refuses a synonym pair matched through the English name of a planned create', () => {
    const file = fixtureFile({
      knownSynonyms: [['Bagel', 'Кефир']],
      categories: [
        { category: 'Напитки', products: [{ name: 'Бейгл', nameEn: 'Bagel' }] },
        { category: 'Молочные продукты', products: [] },
      ],
      batches: { universal: ['batch-015'], text: [] },
    });
    expect(() => planUsBatches(file, SNAPSHOT)).toThrow(/synonym/);
  });

  it('refuses an inventory whose product omits the variants array', () => {
    expect(() =>
      snapshotFromInput({
        format: 'clickmoji-catalog-inventory',
        version: 1,
        categories: [{ name: 'Напитки', products: [{ name: 'Кола', nameEn: 'Cola' }] }],
      })
    ).toThrow(/variants must be an array/);
  });

  it('accepts an explicit empty variants array and counts variants as existing names', () => {
    const snapshot = snapshotFromInput({
      format: 'clickmoji-catalog-inventory',
      version: 1,
      categories: [
        {
          name: 'Напитки',
          products: [
            {
              id: 'p-cola',
              name: 'Кола',
              nameEn: 'Cola',
              variants: [],
            },
            {
              id: 'p-juice',
              name: 'Сок',
              nameEn: 'Juice',
              variants: [{ name: 'Сок яблочный', nameEn: 'Apple juice' }],
            },
          ],
        },
      ],
    });
    // Top-level products keep their ids; variants are names only, never identities (AGE-1465 #19).
    expect(snapshot.categories[0]!.products.map((p) => p.name)).toEqual(['Кола', 'Сок']);
    expect(snapshot.categories[0]!.products.map((p) => p.id)).toEqual(['p-cola', 'p-juice']);
    expect(snapshot.variantNames).toEqual(['Сок яблочный', 'Apple juice']);
  });

  it('refuses a manifest that lists one ledger ID twice, so no replacement is emitted twice', () => {
    const existing = [
      { batch: 'batch-015', kind: 'universal', file: 'batch-015.png', cells: [] },
      { batch: 'batch-015', kind: 'universal', file: 'batch-015.png', cells: [] },
    ] as ManifestEntry[];
    const planned = [entryOf({ id: 'batch-015', kind: 'universal', items: [] })];
    expect(() => mergeManifest(existing, planned, ['batch-015'])).toThrow(/more than once/);
  });

  it('refuses a planned ID that another plan already holds in the manifest', () => {
    const existing = [
      { batch: 'batch-015', kind: 'universal', file: 'batch-015.png', cells: [] },
    ] as ManifestEntry[];
    const planned = [entryOf({ id: 'batch-015', kind: 'universal', items: [] })];
    expect(() => mergeManifest(existing, planned, ['batch-016'])).toThrow(/another plan/);
  });

  it('refuses an entry of the historical plan that grew into the US number range', () => {
    const existing = [
      { batch: 'batch-015', kind: 'universal', file: 'batch-015.png', cells: [] },
    ] as ManifestEntry[];
    expect(() => assertUsRangeFree(existing, ['batch-016'])).toThrow(/number range/);
    expect(() => assertUsRangeFree(existing, ['batch-015'])).not.toThrow();
  });

  it('reads a malformed JSON input with its path and a short reason, never its text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'us-json-'));
    try {
      const path = join(dir, 'candidates-us.json');
      writeFileSync(path, '{"secret":"Ключ-ТЕКСТ", broken');
      let message = '';
      try {
        readJsonFile(path);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain(path);
      expect(message).toMatch(/not valid JSON/);
      expect(message).not.toContain('Ключ-ТЕКСТ');
      expect(() => readJsonFile(join(dir, 'missing.json'))).toThrow(/ENOENT/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
