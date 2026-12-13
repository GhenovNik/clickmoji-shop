import { describe, expect, it } from 'vitest';
import { readTransferSource } from '../../scripts/db-transfer-config';

describe('readTransferSource', () => {
  it('takes the explicitly configured source', () => {
    expect(readTransferSource({ DB_TRANSFER_SOURCE_URL: ' fixture-source ' })).toBe(
      'fixture-source'
    );
  });

  it.each([undefined, '', '  '])(
    'rejects an absent or blank source without fallback (%s)',
    (source) => {
      expect(() =>
        readTransferSource({
          DB_TRANSFER_SOURCE_URL: source,
          DATABASE_URL: 'fixture-secret',
          DB_TRANSFER_TARGET_URL: 'other-fixture-secret',
        })
      ).toThrow('Set DB_TRANSFER_SOURCE_URL to the source database');
    }
  );
});
