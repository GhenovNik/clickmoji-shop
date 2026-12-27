// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { modalFooterDatabaseUrl } from '../../../../tests/e2e/fixtures/modal-footer-db-config';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';
import { labelMainImage } from '@/lib/services/image-locale-report';
import { PUT } from './[productId]/route';

const state = vi.hoisted(() => ({ db: null as PrismaClient | null }));
vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return state.db!;
  },
}));
vi.mock('@/lib/auth-guards', () => ({
  requireAdmin: async () => ({ session: { user: { id: 'admin', role: 'ADMIN' } } }),
}));

let fixtureUrl = modalFooterDatabaseUrl(process.env.IMAGE_LOCALE_TEST_DATABASE_URL);
const id = 'age1908-main-image-api';
const original = '/icon.svg';
const getProduct = () => state.db!.product.findUniqueOrThrow({ where: { id } });
const version = ({
  imageUrl,
  imageTextLocale,
  isCustom,
  updatedAt,
}: Awaited<ReturnType<typeof getProduct>>) => ({
  imageUrl,
  imageTextLocale,
  isCustom,
  updatedAt: updatedAt.toISOString(),
});
const put = (body: object) =>
  PUT(
    new NextRequest(`http://localhost/api/products/${id}`, {
      method: 'PUT',
      headers: { 'accept-language': 'ru' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ productId: id }) }
  );

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

describe.skipIf(!fixtureUrl)('PUT main image on local PostgreSQL', () => {
  let db: PrismaClient;

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    fixtureUrl = await createDatabase(fixtureUrl!);
    db = new PrismaClient({ adapter: createPrismaPgAdapter(fixtureUrl!) });
    state.db = db;
  });
  afterAll(() => db?.$disconnect());
  beforeEach(async () => {
    await db.category.create({ data: { id, name: id, nameEn: id, emoji: '🍐', order: 1908 } });
    await db.product.create({
      data: {
        id,
        categoryId: id,
        name: 'Груша',
        nameEn: 'Pear',
        emoji: '🍐',
        isGlobal: true,
        isCustom: true,
        imageUrl: original,
      },
    });
  });
  afterEach(async () => {
    await db.category.deleteMany({ where: { id } });
  });

  it('keeps a report label when an old editor sends its full snapshot or a client saves only metadata', async () => {
    const { updatedAt, ...oldImage } = version(await getProduct());
    expect(await labelMainImage(db, id, original, new Date(updatedAt), 'none')).toEqual({
      count: 1,
    });

    expect((await put({ ...oldImage, name: 'Старая вкладка' })).status).toBe(200);
    expect((await put({ nameEn: 'Updated pear' })).status).toBe(200);
    expect(await getProduct()).toMatchObject({
      name: 'Старая вкладка',
      nameEn: 'Updated pear',
      imageUrl: original,
      imageTextLocale: 'none',
      isCustom: true,
    });
    expect((await put({ name: 'Lost change', imageUrl: '/other.svg' })).status).toBe(409);
    expect(await getProduct()).toMatchObject({
      name: 'Старая вкладка',
      imageUrl: original,
      imageTextLocale: 'none',
    });
  });

  it('rejects explicit stale edits by version and by image state, with no partial update', async () => {
    expect((await put({ imageUrl: '/unlabelled.svg' })).status).toBe(200);
    const initial = await getProduct();
    const body = {
      name: 'Не сохранено',
      localizedImages: { en: '/en.svg' },
      imageUrl: '/other.svg',
      imageTextLocale: 'en',
      isCustom: true,
    };
    const expectConflict = async (mainImageBaseline: ReturnType<typeof version>) => {
      const response = await put({ ...body, mainImageBaseline });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        code: 'MAIN_IMAGE_CONFLICT',
        error: expect.stringContaining('Обновите форму'),
      });
    };
    await db.product.update({
      where: { id },
      data: { updatedAt: new Date(initial.updatedAt.getTime() + 1) },
    });
    await expectConflict(version(initial));
    const fresh = await getProduct();
    await db.product.update({
      where: { id },
      data: { updatedAt: fresh.updatedAt, imageTextLocale: 'none' },
    });
    await expectConflict(version(fresh));
    const labelled = await getProduct();
    expect(labelled).toMatchObject({
      name: initial.name,
      localizedImages: initial.localizedImages,
      imageUrl: initial.imageUrl,
      imageTextLocale: 'none',
    });
    expect((await put({ ...body, mainImageBaseline: version(labelled) })).status).toBe(200);
    expect(await getProduct()).toMatchObject({
      name: body.name,
      imageUrl: body.imageUrl,
      imageTextLocale: 'en',
      localizedImages: body.localizedImages,
    });
  });

  it.each([{ isCustom: false }, { imageUrl: '/replacement.svg' }])(
    'rejects an old snapshot changing %j before any metadata, image or variant writes',
    async (change) => {
      await db.product.update({
        where: { id },
        data: { localizedImages: { en: '/en.svg' }, imageUrlEn: '/en.svg' },
      });
      const variant = await db.productVariant.create({
        data: { productId: id, name: 'Долька', nameEn: 'Slice', emoji: '🍐' },
      });
      const { updatedAt, ...snapshot } = version(await getProduct());
      expect(await labelMainImage(db, id, original, new Date(updatedAt), 'none')).toEqual({
        count: 1,
      });
      const before = await getProduct();
      const response = await put({
        ...snapshot,
        ...change,
        name: 'Черновик',
        localizedImages: { en: null, es: '/es.svg' },
        variants: [{ ...variant, name: 'Новое имя варианта' }],
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'MAIN_IMAGE_CONFLICT' });
      expect(await getProduct()).toEqual(before);
      expect(await db.productVariant.findUnique({ where: { id: variant.id } })).toEqual(variant);
    }
  );

  it('accepts only one of two explicit requests with the same baseline under a database row lock', async () => {
    const before = await getProduct();
    const locked = barrier();
    const unblock = barrier();
    const blocker = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${id} FOR UPDATE`;
      locked.release();
      await unblock.wait;
    });
    await Promise.race([locked.wait, blocker]);
    const edits = [
      { name: 'First', imageUrl: '/first.svg', imageTextLocale: 'ru' },
      { name: 'Second', imageUrl: '/second.svg', imageTextLocale: 'en' },
    ];
    const pending = Promise.all(
      edits.map((edit) =>
        put({
          ...edit,
          isCustom: true,
          mainImageBaseline: version(before),
        })
      )
    );
    try {
      await expect
        .poll(
          async () => {
            const [row] = await db.$queryRaw<Array<{ waiting: number }>>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FROM products%FOR UPDATE%'`;
            return row?.waiting;
          },
          { timeout: 3000, interval: 20 }
        )
        .toBe(2);
    } finally {
      unblock.release();
      await Promise.all([blocker, pending]);
    }
    const statuses = (await pending).map(({ status }) => status);
    expect([...statuses].sort()).toEqual([200, 409]);
    const after = await getProduct();
    expect(after).toMatchObject(edits[statuses.indexOf(200)]!);
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
  });
});
