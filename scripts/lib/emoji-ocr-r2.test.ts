// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { failureLines } from './cli-failure';
import {
  parseManifest,
  planUsBatches,
  readManifestFile,
  UsPlanError,
  type Snapshot,
  type UsCandidatesFile,
} from './emoji-us-batches';
import { StagedWriteRefused } from './staged-write';

// AGE-1465 OCR r2: #2 (a refused direct write is reported with its instruction), #11 (the manifest is
// validated at run time) and #12 (a synonym pair split between two candidates).

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const cell = (over: Record<string, unknown> = {}) => ({
  cell: 1,
  category: 'Овощи',
  name: 'Морковь',
  nameEn: 'Carrot',
  action: 'create',
  ...over,
});
const entry = (over: Record<string, unknown> = {}) => ({
  batch: 'batch-015',
  kind: 'universal',
  file: 'batch-015.png',
  cells: [cell()],
  ...over,
});

describe('parseManifest (AGE-1465 #11)', () => {
  it('accepts a real-shaped manifest and keeps fields the plans do not read', () => {
    const raw = [
      entry({
        cells: [cell({ gaps: true, supersededBy: 'text-001#1', hint: 'a carrot', text: true })],
      }),
      entry({ batch: 'text-010', kind: 'text', fileEn: 'text-010-en.png' }),
      entry({
        batch: 'batch-101',
        cells: [cell({ action: 'update-image', productId: 'p-1', refresh: true })],
      }),
    ];
    expect(parseManifest(raw, 'manifest.json')).toBe(raw);
    expect(parseManifest([], 'manifest.json')).toEqual([]);
  });

  it.each([
    [null, 'manifest.json: must hold a list of entries'],
    [{ batch: 'batch-001' }, 'manifest.json: must hold a list of entries'],
    [[null], 'manifest.json: entry [0] must be an object'],
    [[entry(), 'text'], 'manifest.json: entry [1] must be an object'],
    [[entry({ batch: 'batch-1' })], 'manifest.json: entry [0]: "batch" must be an ID'],
    [[entry({ batch: 7 })], 'manifest.json: entry [0]: "batch" must be an ID'],
    [[entry({ kind: 'both' })], 'entry [0]: "kind" must be "universal" or "text"'],
    [[entry({ file: 3 })], 'entry [0]: "file" must be a string'],
    [[entry({ file: undefined })], 'entry [0]: "file" must be a string'],
    [[entry({ cells: [] })], 'entry [0]: "cells" must be a list of 1 to 9 cells'],
    [[entry({ cells: [cell(), cell()] })], '"cell" must be unique'],
    [[entry({ cells: [cell({ cell: 2 })] })], '"cell" must be unique'],

    [[entry({ cells: undefined })], 'entry [0]: "cells" must be a list'],
    [[entry(), entry({ cells: 'none' })], 'entry [1]: "cells" must be a list'],
    [[entry({ cells: [null] })], 'entry [0] cell [0] must be an object'],
    [
      [entry({ cells: [cell(), cell({ cell: 0 })] })],
      'entry [0] cell [1]: "cell" must be a positive',
    ],
    [[entry({ cells: [cell({ cell: 1.5 })] })], 'cell [0]: "cell" must be a positive integer'],
    [[entry({ cells: [cell({ name: '' })] })], 'cell [0]: "name" must be a non-empty string'],
    [[entry({ cells: [cell({ nameEn: undefined })] })], 'cell [0]: "nameEn" must be a non-empty'],
    [[entry({ cells: [cell({ category: 4 })] })], 'cell [0]: "category" must be a non-empty'],
    [[entry({ cells: [cell({ action: 'delete' })] })], 'cell [0]: "action" must be one of'],
    [[entry({ cells: [cell({ productId: 5 })] })], 'cell [0]: "productId" must be a string'],
    [[entry({ cells: [cell({ text: 'yes' })] })], 'cell [0]: "text" must be a boolean'],
    [[entry({ cells: [cell({ refresh: false })] })], 'cell [0]: "refresh" must be true'],
  ])('refuses %j with the path and the index', (raw, message) => {
    expect(() => parseManifest(raw, 'manifest.json')).toThrow(UsPlanError);
    expect(() => parseManifest(raw, 'manifest.json')).toThrow(message);
  });

  it('never echoes the offending value', () => {
    const secret = 'https://evil.example/?token=SECRET123';
    for (const raw of [
      [entry({ batch: secret })],
      [entry({ kind: secret })],
      [entry({ cells: [cell({ action: secret })] })],
      [entry({ cells: [cell({ cell: secret })] })],
    ]) {
      let message = '';
      try {
        parseManifest(raw, 'manifest.json');
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('SECRET123');
      expect(message).not.toContain('evil.example');
    }
  });

  it('readManifestFile names the file for an unreadable, malformed or invalid manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'emoji-manifest-'));
    dirs.push(dir);
    const path = join(dir, 'previous.json');
    expect(() => readManifestFile(path)).toThrow(`${path}: cannot be read`);
    writeFileSync(path, '{ not json');
    expect(() => readManifestFile(path)).toThrow(`${path}: not valid JSON`);
    writeFileSync(path, JSON.stringify([null]));
    expect(() => readManifestFile(path)).toThrow(`${path}: entry [0] must be an object`);
    writeFileSync(path, JSON.stringify([entry({ cells: undefined })]));
    expect(() => readManifestFile(path)).toThrow(`${path}: entry [0]: "cells" must be a list`);
    writeFileSync(path, JSON.stringify([entry()]));
    expect(readManifestFile(path)).toHaveLength(1);
  });
});

describe('a known synonym pair split between two candidates (AGE-1465 #12)', () => {
  const snapshot: Snapshot = {
    categories: [{ name: 'Овощи', products: [{ name: 'Морковь', nameEn: 'Carrot', id: 'p-1' }] }],
  };
  const file = (
    products: { name: string; nameEn: string }[],
    knownSynonyms: [string, string][]
  ): UsCandidatesFile => ({
    batches: { universal: ['batch-015'], text: [] },
    redo: [],
    categories: [{ category: 'Овощи', products }],
    knownSynonyms,
  });

  it('refuses when neither spelling is in the catalogue but two candidates would add both', () => {
    const plan = () =>
      planUsBatches(
        file(
          [
            { name: 'Помидор', nameEn: 'Tomato' },
            { name: 'Томат', nameEn: 'Tomato paste' },
          ],
          [['Помидор', 'Томат']]
        ),
        snapshot
      );
    expect(plan).toThrow(UsPlanError);
    expect(plan).toThrow('are known synonyms but are planned as two products');
  });

  it('checks the pair in either order and by the English spelling too', () => {
    const plan = (pair: [string, string]) => () =>
      planUsBatches(
        file(
          [
            { name: 'Помидор', nameEn: 'Tomato' },
            { name: 'Томат', nameEn: 'Tomato paste' },
          ],
          [pair]
        ),
        snapshot
      );
    expect(plan(['Томат', 'Помидор'])).toThrow('planned as two products');
    expect(plan(['tomato', 'Tomato paste'])).toThrow('planned as two products');
  });

  it('allows one candidate to hold both spellings as its own names', () => {
    const batches = planUsBatches(
      file([{ name: 'Помидор', nameEn: 'Томат' }], [['Помидор', 'Томат']]),
      snapshot
    );
    expect(batches).toHaveLength(1);
    expect(batches[0]!.items.map((item) => item.name)).toEqual(['Помидор']);
  });

  it('allows unrelated candidates, and a pair of which only one is planned', () => {
    const batches = planUsBatches(
      file(
        [
          { name: 'Помидор', nameEn: 'Tomato' },
          { name: 'Редис', nameEn: 'Radish' },
        ],
        [['Помидор', 'Томат']]
      ),
      snapshot
    );
    expect(batches[0]!.items).toHaveLength(2);
  });

  it('still refuses a planned name whose synonym the catalogue holds', () => {
    expect(() =>
      planUsBatches(
        file([{ name: 'Каротель', nameEn: 'Baby carrot' }], [['Каротель', 'Морковь']]),
        snapshot
      )
    ).toThrow('already has');
  });
});

describe('failureLines (AGE-1465 #2)', () => {
  it('prints a refused direct write with its instruction, not as an unexpected error', () => {
    const lines = failureLines(
      'emoji-refresh-batches',
      new StagedWriteRefused(
        'writes go only through scripts/emoji-rebuild-all.sh; nothing was written. Use --dry-run to preview.'
      )
    );
    expect(lines).toEqual([
      'emoji-refresh-batches: writes go only through scripts/emoji-rebuild-all.sh; nothing was written. Use --dry-run to preview.',
    ]);
  });

  it('prints a plan error as it is, and reduces anything else to the error class', () => {
    expect(failureLines('emoji-us-batches', new UsPlanError('bad input'))).toEqual([
      'emoji-us-batches: bad input',
    ]);
    const lines = failureLines('emoji-us-batches', new RangeError('echoes /secret/path'));
    expect(lines.join('\n')).toContain('unexpected error');
    expect(lines.join('\n')).toContain('RangeError');
    expect(lines.join('\n')).not.toContain('/secret/path');
    expect(failureLines('emoji-us-batches', 'text')).toEqual([
      'emoji-us-batches failed: unexpected error (see the stack trace only locally)',
      'non-error',
    ]);
  });
});
