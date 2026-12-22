import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminOwnerRefusal } from './admin-owner';
import { isAdminPath } from './admin-path';

describe('adminOwnerRefusal (AGE-2094)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, '', '   ', '\n'])('fails closed when ADMIN_OWNER_ID is %j', (value) => {
    vi.stubEnv('ADMIN_OWNER_ID', value);
    expect(adminOwnerRefusal('owner-id')).toBe('not_configured');
    expect(adminOwnerRefusal('')).toBe('not_configured');
  });

  it('accepts only the trimmed owner id', () => {
    vi.stubEnv('ADMIN_OWNER_ID', '  owner-id\n');
    expect(adminOwnerRefusal('owner-id')).toBeNull();
    expect(adminOwnerRefusal('other-id')).toBe('not_owner');
    expect(adminOwnerRefusal('owner-id ')).toBe('not_owner');
    expect(adminOwnerRefusal('OWNER-ID')).toBe('not_owner');
    expect(adminOwnerRefusal('')).toBe('not_owner');
  });
});

describe('isAdminPath', () => {
  it.each([
    ['/admin', true],
    ['/admin/', true],
    ['/admin/users', true],
    ['/admin-other', false],
    ['/administrator', false],
    ['/', false],
    ['/lists/admin', false],
  ])('%s → %s', (pathname, expected) => {
    expect(isAdminPath(pathname)).toBe(expected);
  });
});
