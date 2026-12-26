// @vitest-environment node
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';
import { cleanUp } from './disposable-cleanup';
import { ownDatabase } from './own-database';

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('failed fixture creation', () => {
  const database = ownDatabase();
  let db: PrismaClient;

  beforeAll(async () => {
    // Deliberately import the normal constructor: forgetting a helper must not bypass the guard.
    db = new PrismaClient({ adapter: createPrismaPgAdapter(await database.create()) });
  });
  afterAll(() => database.remove({ client: () => db?.$disconnect() }));

  it('allows a real JSON equality check, including the Prisma null sentinel', async () => {
    for (const equals of [Prisma.DbNull, {}, []]) {
      const where = { id: 'nonexistent', localizedImages: { equals } };
      await expect(db.product.updateMany({ where, data: { emoji: '' } })).resolves.toEqual({
        count: 0,
      });
    }
  });

  it('also guards transaction clients and clients with another extension', async () => {
    await expect(
      db.$transaction((tx) => tx.user.deleteMany({ where: { id: undefined } }))
    ).rejects.toThrow(/User.deleteMany.*where.id.*undefined/);
    const extended = db.$extends({ name: 'another fixture' });
    await expect(extended.user.updateMany({ data: { name: 'never' } })).rejects.toThrow(
      /User.updateMany.*where.*undefined/
    );
  });

  it('keeps the unrelated row, reports the missing id and finishes cleanup', async () => {
    const email = 'existing@example.test';
    const existing = await db.user.create({ data: { email } });
    const own = await db.user.create({ data: { email: 'own@example.test' } });
    let id: string | undefined;
    const create = async () => {
      id = (await db.user.create({ data: { email } })).id;
    };
    await expect(create()).rejects.toMatchObject({ code: 'P2002' });
    const cleanup = cleanUp({
      failed: () => db.user.deleteMany({ where: { id } }),
      confirmed: () => db.user.deleteMany({ where: { id: own.id } }),
    });
    const error = await cleanup.catch((cause: unknown) => cause);
    expect(await db.user.count({ where: { id: existing.id } })).toBe(1);
    expect(await db.user.count({ where: { id: own.id } })).toBe(0);
    expect(error).toMatchObject({
      message: expect.stringMatching(/User.deleteMany.*where.id.*undefined/),
    });
  });
});
