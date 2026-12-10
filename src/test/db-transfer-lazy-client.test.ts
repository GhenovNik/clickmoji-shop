import { describe, expect, it } from 'vitest';
import { readDbTransferSource } from './db-transfer-source';
import { findTopLevelClientConstructionLines } from './db-transfer-top-level';

describe('db-transfer client lifecycle', () => {
  it('constructs no client at module top level', () => {
    const offenders = findTopLevelClientConstructionLines(readDbTransferSource());
    expect(offenders).toEqual([]);
  });
});
