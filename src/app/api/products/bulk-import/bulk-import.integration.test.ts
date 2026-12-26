// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

// AGE-1897 (finding 20): the admin import compares names with the shared catalogue only. Opt-in:
// set INTEGRATION_DATABASE_URL to a disposable, migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;

vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return {
    prisma: new PrismaClient({
      adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL),
    }),
  };
});
const admin = vi.hoisted(() => ({ user: { id: '', role: 'ADMIN' } }));
const category = vi.hoisted(() => ({ name: '' }));
vi.mock('@/lib/auth-guards', () => ({ requireAdmin: async () => ({ session: admin }) }));
// The monthly AI budget is one row for the whole database, so this test must not spend it.
vi.mock('@/lib/text-ai-call', () => ({
  runTextAiCall: async (_user: unknown, _locale: unknown, call: () => Promise<unknown>) => call(),
}));
vi.mock('@/lib/services/ai-products', () => ({
  processProductBatch: async ({ productNames }: { productNames: string[] }) => ({
    products: productNames.map((name) => ({
      nameRu: name,
      nameEn: `${name} en`,
      categoryName: category.name,
    })),
    promptVersion: 'test',
    model: 'fake',
  }),
}));

describe.skipIf(!url)('bulk import next to private products on PostgreSQL', () => {
  let db: PrismaClient;
  let categoryId: string;
  const tag = Math.random().toString(36).slice(2, 10);

  async function run(productNames: string[]) {
    const { POST } = await import('./route');
    const response = await POST(
      new Request('http://localhost/api/products/bulk-import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ productNames }),
      })
    );
    expect(response.status).toBe(200);
    return (await response.json()).results;
  }

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    admin.user.id = (await db.user.create({ data: { email: `import-${tag}@example.test` } })).id;
    const order = 600000 + Math.floor(Math.random() * 90000);
    category.name = `Импорт ${tag}`;
    const data = { name: category.name, nameEn: `Import ${tag}`, emoji: '🧺', order };
    categoryId = (await db.category.create({ data })).id;
  });
  afterAll(async () => {
    await cleanUp({
      environment: () => vi.unstubAllEnvs(),
      user: () => db?.user.deleteMany({ where: { id: admin.user.id } }),
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      db: () => db?.$disconnect(),
    });
  });

  it('creates a shared product once and leaves the private one alone', async () => {
    const name = `Тархун ${tag}`;
    const own = await db.product.create({
      data: {
        name,
        nameEn: `${name} en`,
        emoji: '',
        categoryId,
        isGlobal: false,
        createdById: admin.user.id,
      },
    });

    const first = await run([name, name]);
    expect(first.success).toHaveLength(1);
    expect(first.skipped).toHaveLength(1);
    const second = await run([name]);
    expect(second.success).toHaveLength(0);
    expect(second.skipped).toHaveLength(1);

    const rows = await db.product.findMany({ where: { name }, orderBy: { isGlobal: 'asc' } });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(own);
    expect(rows[1]).toMatchObject({ id: first.success[0].id, isGlobal: true });
  });
});
