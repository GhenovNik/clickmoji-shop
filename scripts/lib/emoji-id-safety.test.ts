// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { assertHistoricalIds, type Candidate, type PlannedBatch } from '../emoji-batches';
import { planRefreshBatches, type RefreshProduct } from './emoji-refresh-batches';
import {
  batchFingerprint,
  changedUsBatches,
  entryOf,
  nextUsRegistry,
  parseUsRegistry,
  sheetFingerprint,
  UsPlanError,
} from './emoji-us-batches';

// AGE-1465 OCR r2 #10, #21–24: an ID names the content it was issued for, and nothing else.

const NONE = { textNames: new Set<string>(), hints: new Map<string, string>(), reserved: [] };

const item = (name: string, extra: Partial<Candidate> = {}): Candidate => ({
  category: 'Фрукты',
  name,
  nameEn: `${name} en`,
  action: 'update-image',
  ...extra,
});
const batchOf = (id: string, ...names: string[]): PlannedBatch => ({
  id,
  kind: 'universal',
  items: names.map((name) => item(name)),
});

describe('a prompt edit never keeps a refresh ID (OCR r2 #21)', () => {
  const products: RefreshProduct[] = ['Яблоко', 'Груша', 'Слива'].map((name) => ({
    category: 'Фрукты',
    name,
    nameEn: `${name} en`,
  }));

  it('keeps the ID while the persisted fingerprint still matches the content', () => {
    const first = planRefreshBatches(products, NONE);
    const [batch] = first;
    const again = planRefreshBatches(products, {
      ...NONE,
      previous: first.map(entryOf),
      issued: [batch.id],
      issuedFingerprints: new Map([[batch.id, batchFingerprint(batch.kind, batch.items)]]),
    });
    expect(again.map((b) => b.id)).toEqual([batch.id]);
  });

  it('takes a new ID, and reserves the old one, when the registry fingerprint is from an older prompt', () => {
    const first = planRefreshBatches(products, NONE);
    const [batch] = first;
    const again = planRefreshBatches(products, {
      ...NONE,
      // The previous entry and the new plan have the same cells, so both fingerprints render with the
      // new template and match. Only the fingerprint saved at issuance tells the prompt changed.
      previous: first.map(entryOf),
      issued: [batch.id],
      issuedFingerprints: new Map([[batch.id, 'fingerprint-of-the-older-prompt']]),
    });
    expect(again).toHaveLength(1);
    expect(again[0].id).not.toBe(batch.id);
    expect(again[0].id).toBe('batch-102');
  });
});

describe('the explicit cell number is part of a fingerprint (OCR r2 #10)', () => {
  const cells = (numbers: [number, number]) => [
    { ...item('Яблоко'), cell: numbers[0] },
    { ...item('Груша'), cell: numbers[1] },
  ];

  it('changes when two cell numbers are swapped under the same names', () => {
    expect(batchFingerprint('universal', cells([1, 2]))).not.toBe(
      batchFingerprint('universal', cells([2, 1]))
    );
    expect(sheetFingerprint('universal', cells([1, 2]))).not.toBe(
      sheetFingerprint('universal', cells([2, 1]))
    );
  });

  it('is the same as before for sequential cells, with or without the number', () => {
    const plain = [item('Яблоко'), item('Груша')];
    expect(batchFingerprint('universal', cells([1, 2]))).toBe(batchFingerprint('universal', plain));
    expect(sheetFingerprint('universal', cells([1, 2]))).toBe(sheetFingerprint('universal', plain));
  });
});

describe('a US ID keeps the sheet it was issued for (OCR r2 #22, #24)', () => {
  const planned = [batchOf('batch-015', 'Яблоко', 'Груша')];
  const issuedFor = (batch: PlannedBatch) => ({
    issued: [{ batch: batch.id, fingerprint: sheetFingerprint(batch.kind, batch.items) }],
  });

  it('accepts the same content, and a new ID the registry has never seen', () => {
    expect(changedUsBatches([], planned, issuedFor(planned[0]))).toEqual([]);
    expect(changedUsBatches([], planned)).toEqual([]);
  });

  it('refuses an edited prompt even when the committed entry renders the same way', () => {
    const previous = planned.map(entryOf);
    // The fingerprint saved at issuance came from the wording before the edit.
    const older = { issued: [{ batch: 'batch-015', fingerprint: 'sheet-before-the-prompt-edit' }] };
    expect(changedUsBatches(previous, planned)).toEqual([]);
    expect(changedUsBatches(previous, planned, older)).toEqual(['batch-015']);
  });

  it('refuses a retired ID given to other cells, though no manifest entry holds it any more', () => {
    const retired = issuedFor(planned[0]);
    const reissued = [batchOf('batch-015', 'Слива', 'Вишня')];
    expect(changedUsBatches([], reissued)).toEqual([]);
    expect(changedUsBatches([], reissued, retired)).toEqual(['batch-015']);
  });

  it('records each issued ID once and never drops one', () => {
    const first = nextUsRegistry({ issued: [] }, planned);
    const second = nextUsRegistry(first, [batchOf('batch-016', 'Слива')]);
    expect(second.issued.map((entry) => entry.batch)).toEqual(['batch-015', 'batch-016']);
    // A retired ID keeps the fingerprint it was issued with.
    const rewritten = nextUsRegistry(second, [batchOf('batch-015', 'Другое')]);
    expect(rewritten.issued[0]).toEqual(first.issued[0]);
  });

  it('reads the registry strictly', () => {
    expect(parseUsRegistry(undefined)).toEqual({ issued: [] });
    expect(parseUsRegistry({ issued: [{ batch: 'text-010', fingerprint: 'f' }] })).toEqual({
      issued: [{ batch: 'text-010', fingerprint: 'f' }],
    });
    expect(() => parseUsRegistry({ issued: [{ batch: 'batch-101', fingerprint: 'f' }] })).toThrow(
      UsPlanError
    );
    expect(() =>
      parseUsRegistry({
        issued: [
          { batch: 'batch-015', fingerprint: 'a' },
          { batch: 'batch-015', fingerprint: 'b' },
        ],
      })
    ).toThrow('listed twice');
    expect(() => parseUsRegistry({ issued: [null] })).toThrow(UsPlanError);
    expect(() => parseUsRegistry([])).toThrow(UsPlanError);
  });
});

describe('the historical generator stays below the reserved numbers (OCR r2 #23)', () => {
  it('accepts the last historical IDs', () => {
    expect(() => assertHistoricalIds([{ id: 'batch-014' }, { id: 'text-009' }])).not.toThrow();
  });

  it('refuses the first reserved ID of either kind before anything is written', () => {
    expect(() => assertHistoricalIds([{ id: 'batch-015' }])).toThrow('batch-015');
    expect(() => assertHistoricalIds([{ id: 'text-010' }])).toThrow('text-010');
  });
});
