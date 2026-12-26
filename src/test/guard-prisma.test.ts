// @vitest-environment node
import { PrismaClient } from '@prisma/client';
import { afterAll, expect, it } from 'vitest';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// A closed port: a connection error instead of the diagnostic would mean the check came too late.
const db = new PrismaClient({
  adapter: createPrismaPgAdapter('postgresql://127.0.0.1:1/unreachable'),
});
afterAll(() => db.$disconnect());

it('blocks unfiltered operations without connecting', async () => {
  await expect(db.user.deleteMany()).rejects.toThrow(/User.deleteMany: where is undefined/);
  await expect(db.user.deleteMany({ where: {} })).rejects.toThrow(/where is empty/);
  await expect(db.user.delete({ where: { id: undefined } })).rejects.toThrow(
    /User.delete: where.id is undefined/
  );
  await expect(db.user.updateMany({ where: {}, data: {} })).rejects.toThrow(
    /User.updateMany: where is empty/
  );
});

it('checks every branch, including shorthand fields, filters and arrays', async () => {
  await expect(db.product.deleteMany({ where: { categoryId: undefined } })).rejects.toThrow(
    'where.categoryId is undefined'
  );
  await expect(
    db.product.updateMany({ where: { createdById: undefined }, data: {} })
  ).rejects.toThrow('where.createdById is undefined');
  await expect(
    db.user.deleteMany({ where: { OR: [{ id: 'own' }, { id: { in: ['own', undefined!] } }] } })
  ).rejects.toThrow('where.OR[1].id.in[1] is undefined');
  await expect(db.user.deleteMany({ where: { AND: [{}] } })).rejects.toThrow(
    'where.AND[0] is empty'
  );
  await expect(db.user.deleteMany({ where: { NOT: [] } })).rejects.toThrow('where.NOT is empty');
  await expect(db.user.deleteMany({ where: { id: '' } })).rejects.toThrow('where.id is empty');
  await expect(db.user.deleteMany({ where: { NOT: { id: { in: [] } } } })).rejects.toThrow(
    'where.NOT.id.in is empty'
  );
  await expect(db.user.deleteMany({ where: { id: {} } })).rejects.toThrow('where.id is empty');
});

it('keeps Playwright on the guarded constructor, including fixture modules', () => {
  const paths = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'tests/e2e*'],
    { encoding: 'utf8' }
  )
    .split('\0')
    .filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  expect(paths).toContain('tests/e2e/variant-add.local.spec.ts');
  const raw = /['"`](?:@prisma\/client(?:\/[^'"`]*)?|[^'"`]*\/lib\/prisma(?:\.[jt]s)?)['"`]/;
  expect(paths.filter((path) => raw.test(readFileSync(path, 'utf8')))).toEqual([]);
});
