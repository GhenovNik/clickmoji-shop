import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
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

// AGE-2156, D7: a new deletion of a person must ask about the owner too.
it('every deletion of a person in the application asks about the owner', () => {
  const deleting = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) => !file.startsWith('test/'))
    .map((file) => ({ file, source: readFileSync(path.join('src', file), 'utf8') }))
    .filter(({ source }) => /\buser\s*\.delete(Many)?\(|DELETE\s+FROM\s+"?users\b/i.test(source));
  expect(deleting.map(({ file }) => file).sort()).toEqual([
    'lib/account.ts',
    'lib/family/membership.ts',
    'lib/guest-cleanup.ts',
    'lib/registration-undo.ts',
  ]);
  for (const { file, source } of deleting) {
    expect(source, file).toMatch(/\b(adminOwnerRefusal|exceptAdminOwner)\(/);
  }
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
