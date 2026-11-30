// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { requireRegistryCovers, type RefreshRegistry } from './emoji-refresh-batches';
import { UsPlanError } from './emoji-us-batches';

// AGE-1465 #19: a manifest that names a refresh ID the registry does not list must stop the plan.
const registry: RefreshRegistry = {
  schema_version: 1,
  issued: [
    { batch: 'batch-101', fingerprint: 'aaa' },
    { batch: 'text-101', fingerprint: 'bbb' },
  ],
};

describe('requireRegistryCovers (AGE-1465 #19)', () => {
  it('passes when every refresh ID the manifest names is in the registry', () => {
    expect(() => requireRegistryCovers(registry, ['batch-101', 'text-101'])).not.toThrow();
  });

  it('ignores IDs outside the refresh range (the historical and US plans)', () => {
    expect(() =>
      requireRegistryCovers(registry, ['batch-001', 'batch-015', 'text-010'])
    ).not.toThrow();
  });

  it('refuses a refresh ID the registry lacks, and names it', () => {
    expect(() => requireRegistryCovers(registry, ['batch-101', 'batch-102'])).toThrow(UsPlanError);
    expect(() => requireRegistryCovers(registry, ['batch-102'])).toThrow(/batch-102/);
  });

  it('refuses every refresh ID when the registry is empty (a missing file)', () => {
    const empty: RefreshRegistry = { schema_version: 1, issued: [] };
    expect(() => requireRegistryCovers(empty, ['batch-101'])).toThrow(/refresh-ids\.json/);
  });
});
