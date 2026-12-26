// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBackfill } from '../../scripts/lib/localized-pictures-backfill';
import { createPrismaPgAdapter } from './prisma-adapter';

// AGE-2097, PR A: the family tables exist, but the application does not know them. The database alone must
// refuse to lose or change family data through the present routes and scripts, which are run here as they are.
// Opt-in and destructive: INTEGRATION_DATABASE_URL and DATABASE_URL name one disposable, migrated database
// on 127.0.0.1 whose name ends in `_test`. The db-transfer case also needs PostgreSQL 17 tools in PATH.
let url = process.env.INTEGRATION_DATABASE_URL;

const session = vi.hoisted(() => ({ userId: 'admin', role: 'ADMIN' }));
const mail = vi.hoisted(() => ({ send: async (_request: { email: string }): Promise<void> => {} }));
vi.mock('@/lib/auth-guards', () => {
  const guard = async () => ({
    session: { user: { id: session.userId, role: session.role, isGuest: false } },
  });
  return { requireUser: guard, requireAdmin: guard };
});
vi.mock('@/lib/auth', () => ({ auth: async () => ({ user: { id: session.userId } }) }));
vi.mock('@/lib/email', async (original) => ({
  ...(await original<typeof import('@/lib/email')>()),
  isEmailVerificationRequired: () => true,
  sendVerificationEmail: (request: { email: string }) => mail.send(request),
}));
// The routes of the account and the users keep the text of an error out of the log (log-failure.ts), and
// only that text names the refusing key. So the errors that they hand over are read here.
const failures = vi.hoisted((): unknown[] => []);
vi.mock('@/lib/log-failure', async (original) => {
  const real = await original<typeof import('@/lib/log-failure')>();
  return {
    ...real,
    logFailure: (what: string, error: unknown) => {
      failures.push(error);
      real.logFailure(what, error);
    },
  };
});

const REFUSED = {
  product: 'a family product is written only by its family',
  family: 'the family of a product never changes',
  variant: 'a family product has no variants',
  user: 'family_members_userId_fkey',
};
const PASSWORD = 'Password123';
const FAMILY_TABLES = [
  'families',
  'family_members',
  'family_lists',
  'family_items',
  'family_events',
  'family_notifications',
];

type Row = Record<string, unknown>;
type State = Record<string, Row[]>;

describe.skipIf(!url)('family tables on disposable PostgreSQL', () => {
  let db: PrismaClient;
  // One connection only: every transaction runs on the same backend.
  let single: PrismaClient;
  let hash: string;

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (parsed.hostname !== '127.0.0.1' || !/^\/[a-z0-9_]+_test$/.test(parsed.pathname)) {
      throw new Error(
        'This destructive fixture requires a disposable *_test database on 127.0.0.1'
      );
    }
    if (process.env.DATABASE_URL !== url) {
      throw new Error('DATABASE_URL must equal INTEGRATION_DATABASE_URL for this fixture');
    }
    // Neither a shared Redis nor a provider may be reached from here.
    for (const name of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'RESEND_API_KEY']) {
      vi.stubEnv(name, '');
    }
    url = await createDatabase(url);
    db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
    single = new PrismaClient({ adapter: new PrismaPg({ connectionString: url!, max: 1 }) });
    hash = await bcrypt.hash(PASSWORD, 4);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await Promise.all([db?.$disconnect(), single?.$disconnect()]);
  });

  const allow = (tx: Prisma.TransactionClient, family: string) =>
    tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${family}, true)`;

  // A family of `member` alone, or of `member` and Boris, with every kind of row that can be lost.
  async function seedFamily(member: string, last: boolean) {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO families (id, name, "inviteHash", "inviteUntil", revision)
        VALUES ('fam', 'Семья', 'hash', now() + interval '1 day', 7)`;
      await tx.$executeRaw`INSERT INTO family_members ("userId", "familyId") VALUES (${member}, 'fam')`;
      if (!last) {
        await tx.$executeRaw`INSERT INTO family_members ("userId", "familyId") VALUES ('boris', 'fam')`;
      }
      await allow(tx, 'fam');
      await tx.$executeRaw`INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "familyId",
          "isCustom", "imageUrl", "imageUrlEn", "emojiPending", "updatedAt")
        VALUES ('fam-jam', 'Печенье', 'Family cookies', '', 'home', false, 'fam',
          true, 'https://utfs.io/f/family-jam.webp', 'https://utfs.io/f/family-jam-en.webp', true, now())`;
      await tx.$executeRaw`INSERT INTO family_lists
          (id, "familyId", name, "authorId", "assigneeId", "completedById", "updatedAt", "publishedAt", "completedAt")
        VALUES ('draft', 'fam', 'Черновик', ${member}, 'boris', NULL, now(), NULL, NULL),
          ('open', 'fam', 'К покупке', ${member}, ${member}, NULL, now(), now(), NULL),
          ('done', 'fam', 'Куплено', ${member}, ${member}, ${member}, now(), now(), now()),
          ('other-draft', 'fam', 'Черновик Бориса', 'boris', ${member}, NULL, now(), NULL, NULL)`;
      await tx.$executeRaw`INSERT INTO family_items
          (id, "listId", "productId", "variantId", "productName", "variantName", note, "addedById", "purchasedById", "updatedAt")
        VALUES ('i-draft', 'draft', 'apple', NULL, 'Яблоко', NULL, NULL, ${member}, NULL, now()),
          ('i-open', 'open', 'apple', 'gala', 'Яблоко', 'Гала', '2 кг', ${member}, NULL, now()),
          ('i-done', 'done', 'fam-jam', NULL, 'Печенье', NULL, NULL, ${member}, ${member}, now())`;
      await tx.$executeRaw`INSERT INTO family_events (id, "familyId", "actorId", "subjectId", type, "listId", "listName")
        VALUES ('e-open', 'fam', ${member}, NULL, 'list_published', 'open', 'К покупке'),
          ('e-draft', 'fam', ${member}, NULL, 'test', 'draft', 'Черновик')`;
      await tx.$executeRaw`INSERT INTO family_notifications (id, "recipientId", "actorId", "listId", event)
        VALUES ('n-member', ${member}, 'boris', 'open', 'published')`;
      if (!last) {
        await tx.$executeRaw`INSERT INTO family_notifications (id, "recipientId", "actorId", "listId", event)
          VALUES ('n-boris', 'boris', ${member}, 'open', 'published')`;
      }
    });
  }

  beforeEach(async () => {
    session.userId = 'admin';
    session.role = 'ADMIN';
    mail.send = async () => {};
    await db.$executeRaw`TRUNCATE TABLE users, categories, families, emoji_library_items,
      email_verification_tokens, password_reset_tokens CASCADE`;
    await db.user.createMany({
      data: [
        { id: 'admin', email: 'admin@example.test', role: 'ADMIN' as const },
        { id: 'anna', email: 'anna@example.test', password: hash },
        { id: 'boris', email: 'boris@example.test' },
        { id: 'carl', email: 'carl@example.test', password: hash },
      ],
    });
    await db.category.createMany({
      data: [
        { id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', emoji: '🍎', order: 1 },
        // The family product is here, next to a product of the shared catalogue.
        { id: 'home', name: 'Своё', nameEn: 'Home', emoji: '🏠', order: 2 },
        { id: 'empty', name: 'Пустая', nameEn: 'Empty', emoji: '📦', order: 3 },
      ],
    });
    const product = { emoji: '', categoryId: 'fruit' };
    await db.product.createMany({
      data: [
        { ...product, id: 'apple', name: 'Яблоко', nameEn: 'Apple' },
        { ...product, id: 'soap', name: 'Мыло', nameEn: 'Soap', categoryId: 'home' },
      ],
    });
    await db.productVariant.create({
      data: { id: 'gala', name: 'Гала', nameEn: 'Gala', emoji: '', productId: 'apple' },
    });
  });

  // Every row of every table, so a refusal is known to have left nothing behind.
  async function stateOf(client: PrismaClient = db): Promise<State> {
    const tables = await client.$queryRaw<{ name: string }[]>`
      SELECT relname::text AS name FROM pg_class
      WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname <> '_prisma_migrations'
      ORDER BY 1`;
    const state: State = {};
    for (const { name } of tables) {
      const rows = await client.$queryRawUnsafe<{ row: Row }[]>(
        `SELECT to_jsonb(t) AS row FROM "${name}" t ORDER BY to_jsonb(t)::text COLLATE "C"`
      );
      state[name] = rows.map(({ row }) => row);
    }
    return state;
  }
  // What INV-5 protects: the six tables, the family products and the category that holds them.
  const familyOf = (state: State) => ({
    ...Object.fromEntries(FAMILY_TABLES.map((name) => [name, state[name]])),
    products: state.products.filter((row) => row.familyId !== null),
    category: state.categories.filter((row) => row.id === 'home'),
  });
  const ids = (rows: Row[]) => rows.map((row) => row.id).sort();

  async function messageOf(run: () => Promise<unknown>): Promise<string> {
    try {
      await run();
    } catch (error) {
      return `${String(error)} ${JSON.stringify(error)}`;
    }
    return 'NOT REFUSED';
  }
  // The routes answer 500 and log the reason: a refusal for another reason must not pass for this one.
  async function routeRefuses(run: () => Promise<Response>, reason: string) {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    failures.length = 0;
    try {
      const response = await run();
      const logged = [...log.mock.calls.flat(), ...failures]
        .map((part) => `${String(part)} ${JSON.stringify(part)}`)
        .join('\n');
      expect(logged).toContain(reason);
      expect(response.status).toBe(500);
    } finally {
      log.mockRestore();
    }
  }
  // Since PR B the service names the reason itself, with a typed answer.
  async function routeAnswers(run: () => Promise<Response>, status: number, code: string) {
    const response = await run();
    expect([response.status, (await response.json()).code]).toEqual([status, code]);
  }
  const json = (method: string, body?: unknown) =>
    new Request('http://localhost/api', {
      method,
      headers: { 'content-type': 'application/json', 'accept-language': 'en' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  // Not spawnSync: the scripts talk to the database while this process keeps its own connections.
  const script = (
    name: string,
    args: string[] = [],
    options: { cwd?: string; env?: object } = {}
  ) =>
    new Promise<{ status: number; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'), join(process.cwd(), name), ...args],
        {
          cwd: options.cwd ?? process.cwd(),
          env: {
            PATH: process.env.PATH,
            NODE_ENV: 'test',
            DATABASE_URL: url,
            TSX_TSCONFIG_PATH: join(process.cwd(), 'tsconfig.json'),
            ...options.env,
          },
          timeout: 60_000,
          maxBuffer: 32 * 1024 * 1024,
        },
        (error, stdout, stderr) =>
          resolve({
            status: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
            output: stdout + stderr,
          })
      );
    });

  describe('objects', () => {
    it('indexes every foreign key of the family tables by its first column', async () => {
      const rows = await db.$queryRaw<{ key: string; onDelete: string; indexed: boolean }[]>`
        SELECT c.conname::text AS key, c.confdeltype::text AS "onDelete",
          EXISTS (SELECT FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1]
            AND i.indpred IS NULL) AS indexed
        FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.contype = 'f' AND (t.relname = ANY(${FAMILY_TABLES}) OR c.conname = 'products_familyId_fkey')
        ORDER BY c.conname COLLATE "C"`;
      expect(rows.filter(({ indexed }) => !indexed)).toEqual([]);
      const rules = { c: 'CASCADE', n: 'SET NULL', r: 'RESTRICT' } as Record<string, string>;
      expect(Object.fromEntries(rows.map(({ key, onDelete }) => [key, rules[onDelete]]))).toEqual({
        family_events_actorId_fkey: 'SET NULL',
        family_events_familyId_fkey: 'CASCADE',
        family_events_listId_fkey: 'SET NULL',
        family_events_subjectId_fkey: 'SET NULL',
        family_items_addedById_fkey: 'SET NULL',
        family_items_listId_fkey: 'CASCADE',
        family_items_productId_fkey: 'SET NULL',
        family_items_purchasedById_fkey: 'SET NULL',
        family_items_variantId_fkey: 'SET NULL',
        family_lists_assigneeId_fkey: 'SET NULL',
        family_lists_authorId_fkey: 'SET NULL',
        family_lists_completedById_fkey: 'SET NULL',
        family_lists_familyId_fkey: 'CASCADE',
        family_members_familyId_fkey: 'CASCADE',
        family_members_userId_fkey: 'RESTRICT',
        family_notifications_actorId_fkey: 'SET NULL',
        family_notifications_listId_fkey: 'CASCADE',
        family_notifications_recipientId_fkey: 'CASCADE',
        products_familyId_fkey: 'CASCADE',
      });
    });

    it('refuses what the keys and checks forbid', async () => {
      await seedFamily('anna', false);
      const before = await stateOf();
      const refused = async (sql: string, reason: string) =>
        expect(
          await messageOf(() =>
            db.$transaction(async (tx) => {
              await allow(tx, 'fam');
              await tx.$executeRawUnsafe(sql);
            })
          )
        ).toContain(reason);
      await refused(
        `UPDATE family_lists SET "completedAt" = now() WHERE id = 'draft'`,
        'family_lists_completed_published_check'
      );
      const scope = 'products_family_scope_check';
      await refused(`UPDATE products SET "isGlobal" = true WHERE id = 'fam-jam'`, scope);
      await refused(`UPDATE products SET "createdById" = 'anna' WHERE id = 'fam-jam'`, scope);
      await refused(
        `INSERT INTO family_members ("userId", "familyId") VALUES ('anna', 'fam')`,
        'family_members_pkey'
      );
      await refused(
        `INSERT INTO families (id, name, "inviteHash") VALUES ('f2', 'x', 'hash')`,
        'families_inviteHash_key'
      );
      await refused(
        `INSERT INTO family_notifications (id, "recipientId", "listId", event) VALUES ('n2', 'anna', 'open', 'published')`,
        'family_notifications_recipientId_listId_event_key'
      );
      expect(await stateOf()).toEqual(before);
    });
  });

  describe('present deletions of a user', () => {
    const own = async (userId: string) => {
      session.userId = userId;
      session.role = 'USER';
      const { DELETE } = await import('@/app/api/account/route');
      return DELETE(json('DELETE', { password: PASSWORD }));
    };
    const byAdmin = async (userId: string) => {
      const { DELETE } = await import('@/app/api/users/[userId]/route');
      return DELETE(json('DELETE'), { params: Promise.resolve({ userId }) });
    };
    // The mail fails after `meanwhile`, so the route takes the registration back.
    const register = async (meanwhile: (userId: string) => Promise<void>) => {
      mail.send = async ({ email }) => {
        const { id } = await db.user.findUniqueOrThrow({ where: { email } });
        await meanwhile(id);
        throw new Error('mail is down');
      };
      const { POST } = await import('@/app/api/auth/register/route');
      const email = `new-${Math.random().toString(36).slice(2)}@example.test`;
      return POST(json('POST', { email, password: PASSWORD, name: 'New' }));
    };
    const stale = { isGuest: true, guestLastActiveAt: new Date('2020-01-01T00:00:00Z') };
    const plain = (userId: string) => db.$executeRaw`DELETE FROM users WHERE id = ${userId}`;

    describe.each([
      ['the last member', true],
      ['one of two members', false],
    ])('%s', (_name, last) => {
      it('is refused for the own account', async () => {
        await seedFamily('anna', last);
        await db.product.create({
          data: {
            id: 'anna-private',
            name: 'Личное',
            nameEn: 'Private',
            emoji: '',
            categoryId: 'fruit',
            isGlobal: false,
            createdById: 'anna',
          },
        });
        const before = await stateOf();
        await routeAnswers(() => own('anna'), 409, 'CONSENT_REQUIRED');
        expect(await stateOf()).toEqual(before);
      });

      it('is refused for an administrator', async () => {
        await seedFamily('anna', last);
        const before = await stateOf();
        await routeAnswers(() => byAdmin('anna'), 409, 'CONSENT_REQUIRED');
        expect(await stateOf()).toEqual(before);
      });

      it('is refused for the undo of a registration', async () => {
        let before: State = {};
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const response = await register(async (userId) => {
          await seedFamily(userId, last);
          before = await stateOf();
        });
        log.mockRestore();
        expect(response.status).toBe(503);
        expect(before.family_members).toHaveLength(last ? 1 : 2);
        // The account and the token of the mail stay together.
        expect(before.email_verification_tokens).toHaveLength(1);
        expect(await stateOf()).toEqual(before);
      });

      it('is refused for the guest cleanup', async () => {
        await db.user.update({ where: { id: 'anna' }, data: stale });
        await seedFamily('anna', last);
        const before = await stateOf();
        const run = await script('scripts/guest-cleanup.ts');
        // One refused guest is reported and does not fail the run.
        expect(run.output).toContain('"deletedCount":0,"refusedCount":1');
        expect(run.status).toBe(0);
        expect(await stateOf()).toEqual(before);
      });

      it('is refused for plain SQL, also with the settings of a departure', async () => {
        await seedFamily('anna', last);
        const before = await stateOf();
        expect(await messageOf(() => plain('anna'))).toContain(REFUSED.user);
        const withSettings = () =>
          db.$transaction(async (tx) => {
            await allow(tx, 'fam');
            await tx.$executeRaw`SELECT set_config('clickmoji.family_departure_reason', 'account_deleted', true)`;
            await tx.$executeRaw`DELETE FROM users WHERE id = 'anna'`;
          });
        expect(await messageOf(withSettings)).toContain(REFUSED.user);
        expect(await stateOf()).toEqual(before);
      });
    });

    it('works as before for a user without a family', async () => {
      await seedFamily('anna', false);
      const family = familyOf(await stateOf());
      const gone = async (id: string) =>
        expect(await db.user.findUnique({ where: { id } })).toBeNull();

      expect((await own('carl')).status).toBe(200);
      await gone('carl');

      session.userId = 'admin';
      await db.user.create({ data: { id: 'dora', email: 'dora@example.test' } });
      expect((await byAdmin('dora')).status).toBe(200);
      await gone('dora');

      let registered = '';
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const answer = await register(async (id) => {
        registered = id;
      });
      log.mockRestore();
      expect(answer.status).toBe(503);
      expect(registered).not.toBe('');
      await gone(registered);

      await db.user.create({ data: { id: 'guest', email: 'g@guest.clickmoji.invalid', ...stale } });
      const cleanup = await script('scripts/guest-cleanup.ts');
      expect(cleanup.output).toContain('"deletedCount":1');
      expect(cleanup.status).toBe(0);
      await gone('guest');

      await db.user.create({ data: { id: 'erik', email: 'erik@example.test' } });
      expect(await plain('erik')).toBe(1);
      expect(familyOf(await stateOf())).toEqual(family);
    });
  });

  describe('present writers of the catalogue', () => {
    let before: State;
    beforeEach(async () => {
      await seedFamily('anna', false);
      before = await stateOf();
    });
    const unchanged = async () => expect(await stateOf()).toEqual(before);
    const put = async (productId: string, body: object) => {
      const { PUT } = await import('@/app/api/products/[productId]/route');
      return PUT(json('PUT', body), { params: Promise.resolve({ productId }) });
    };

    // Since PR B the routes of the catalogue do not find a family product at all; the guard of the
    // database stays behind them (`the guard of family products` below asks it directly).
    it.each([
      ['a name', { name: 'Чужое', nameEn: 'Taken' }],
      ['a category', { categoryId: 'fruit' }],
      ['a picture language', { localizedImages: { en: 'https://utfs.io/f/new.webp' } }],
      ['a variant', { variants: [{ name: 'Большая', nameEn: 'Large' }] }],
    ])('product PUT of %s is refused', async (_name, body) => {
      await routeRefuses(() => put('fam-jam', body), 'P2025');
      await unchanged();
    });

    it('product DELETE is refused', async () => {
      const { DELETE } = await import('@/app/api/products/[productId]/route');
      const params = Promise.resolve({ productId: 'fam-jam' });
      await routeRefuses(() => DELETE(json('DELETE'), { params }), 'P2025');
      await unchanged();
    });

    it('a move to another category takes the other products of the request only', async () => {
      const { POST } = await import('@/app/api/products/move-category/route');
      const response = await POST(
        json('POST', { productIds: ['soap', 'fam-jam'], newCategoryId: 'fruit' })
      );
      expect(response.status).toBe(200);
      expect((await response.json()).movedCount).toBe(1);
      expect(familyOf(await stateOf())).toEqual(familyOf(before));
    });

    it('the delete of its category is refused as a whole', async () => {
      const { DELETE } = await import('@/app/api/categories/[categoryId]/route');
      const params = Promise.resolve({ categoryId: 'home' });
      await routeAnswers(() => DELETE(json('DELETE'), { params }), 409, 'CATEGORY_IN_USE');
      await unchanged();
    });

    it('the picture queue neither offers nor saves it', async () => {
      // The queue keeps its scope and the ready picture in Redis; only that store is replaced.
      const scope = '11111111-2222-3333-4444-555555555555';
      const stored: Record<string, string> = {
        [`pending-emoji:scope:${scope}`]: JSON.stringify({ userId: 'admin', ids: ['fam-jam'] }),
        'pending-emoji:attempt:fam-jam': 'https://utfs.io/f/queue.webp',
      };
      vi.stubEnv('UPSTASH_REDIS_REST_URL', 'http://redis.invalid');
      vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'x');
      vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
        const [command, ...keys] = JSON.parse(init.body) as string[];
        const values = keys.map((key) => stored[key] ?? null);
        return Response.json({ result: command === 'MGET' ? values : values[0] });
      });
      try {
        const route = await import('@/app/api/admin/products/pending-emoji/route');
        const queue = await route.GET(new Request('http://localhost/api'));
        expect(queue.status).toBe(200);
        expect((await queue.json()).products).toEqual([]);
        const saved = await route.PUT(json('PUT', { scope, productId: 'fam-jam' }));
        expect(saved.status).toBe(404);
      } finally {
        vi.unstubAllGlobals();
        vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
        vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
      }
      await unchanged();
    });

    it('the picture import does not write it, by its name or by its id', async () => {
      const { default: sharp } = await import('sharp');
      const { applyCell, loadCatalogIndex, planProduct } =
        await import('@/lib/services/emoji-batch-import');
      const background = { r: 200, g: 40, b: 40, alpha: 1 };
      const ru = await sharp({ create: { width: 90, height: 90, channels: 4, background } })
        .png()
        .toBuffer();
      const cell = {
        cell: 1,
        name: 'Печенье',
        nameEn: 'Family cookies',
        category: 'Своё',
        action: 'update-image' as const,
      };
      const upload = vi.fn(async () => 'https://utfs.io/f/imported.webp');
      const plan = (product: ReturnType<typeof planProduct>) => ({
        ref: 'batch-900#1',
        batch: 'batch-900',
        batchKind: 'universal' as const,
        cell,
        images: { ru },
        stored: {},
        product,
      });
      const link = { kind: 'link' as const, productId: 'fam-jam', productName: 'Печенье' };
      const linked = await applyCell(db, plan({ ...link, categoryId: 'home' }), upload);
      expect(linked.product).toBe('conflict');
      expect(familyOf(await stateOf())).toEqual(familyOf(before));

      // By name the import does not see it, so it adds a product of its own to the shared catalogue.
      const byName = planProduct(cell, await loadCatalogIndex(db));
      expect(byName.kind).toBe('create');
      expect((await applyCell(db, plan(byName), upload)).product).toBe('created');
      expect(familyOf(await stateOf())).toEqual(familyOf(before));
    });

    it('the writers of picture languages do not touch it', async () => {
      // Without a language address of its own the dictionary of this row would be filled.
      await applyBackfill(db);
      await unchanged();

      await db.emojiLibraryItem.create({
        data: {
          sourceRef: 'batch-901#1',
          groupKey: 'batch-901#1',
          source: 'batch',
          locale: 'ru',
          name: 'Печенье',
          imageUrl: 'https://utfs.io/f/family-jam.webp',
        },
      });
      before = await stateOf();
      const { importImageLocaleCell } = await import('@/lib/services/image-locale-cells');
      const spanish = {
        sourceRef: 'batch-901#1:es',
        groupKey: 'batch-901#1',
        locale: 'es',
        imageUrl: 'https://utfs.io/f/family-jam-es.webp',
      };
      expect((await importImageLocaleCell(db, spanish)).changed).toEqual({
        product: 0,
        variant: 0,
      });
      expect(familyOf(await stateOf())).toEqual(familyOf(before));
    });

    it('the clean-up scripts do not write it', async () => {
      const { CATALOG_CLEANUP_PLAN } = await import('@/lib/services/catalog-cleanup');
      // An older product of the shared catalogue has the same name. The script itself gives every
      // category it is missing the same unique order, so both are here already.
      const older = new Date('2020-01-01T00:00:00Z');
      const cookies = { name: 'Печенье', nameEn: 'Coockies', emoji: '', categoryId: 'fruit' };
      await db.product.create({ data: { ...cookies, createdAt: older } });
      await db.category.createMany({
        data: ['Рыба и морепродукты', 'Сладости'].map((name, i) => ({
          name,
          nameEn: name,
          emoji: '',
          order: 900 + i,
        })),
      });
      const reassigned = await script('scripts/db-products.ts', ['reassign']);
      expect(reassigned.output).toContain('Сладости: moved 1 products');
      expect(reassigned.status, reassigned.output).toBe(0);
      expect(familyOf(await stateOf())).toEqual(familyOf(before));

      // For the next script the family product would be the duplicate of the shared one.
      const deduplicated = await script('scripts/db-products.ts', ['remove-duplicate-products']);
      expect(deduplicated.output).not.toContain('fam-jam');
      expect(deduplicated.status, deduplicated.output).toBe(0);
      expect(familyOf(await stateOf())).toEqual(familyOf(before));

      // The whole plan of the catalogue clean-up runs, and its rename takes the shared product only.
      await db.category.createMany({
        data: ['Oils & Sauces', 'Fish & Seafood'].map((nameEn, i) => ({
          name: nameEn,
          nameEn,
          emoji: '',
          order: 2000 + i,
        })),
      });
      await db.product.createMany({
        data: CATALOG_CLEANUP_PLAN.moves.map(({ product }) => ({
          ...product,
          emoji: '',
          categoryId: 'fruit',
        })),
      });
      const cleaned = await script('scripts/catalog-cleanup.ts', ['--apply']);
      expect(cleaned.output).toContain('rename Печенье / Coockies → Печенье / Cookies');
      expect(cleaned.status).toBe(0);
      expect(familyOf(await stateOf())).toEqual(familyOf(before));

      // The clean-up of stored files sees its pictures as used.
      const files = ['family-jam.webp', 'family-jam-en.webp', 'nobody.webp'];
      const used = await db.$queryRaw<{ key: string }[]>`
        SELECT stored_image_named_keys(${files}::text[]) AS key ORDER BY 1`;
      expect(used.map(({ key }) => key)).toEqual(['family-jam-en.webp', 'family-jam.webp']);
    });

    it('a variant is neither added to it nor moved to it, with the setting too', async () => {
      const add = Prisma.sql`INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "updatedAt")
        VALUES ('v', 'v', 'v', '', 'fam-jam', now())`;
      const move = Prisma.sql`UPDATE product_variants SET "productId" = 'fam-jam' WHERE id = 'gala'`;
      for (const statement of [add, move]) {
        expect(await messageOf(() => db.$executeRaw(statement))).toContain(REFUSED.variant);
        const allowed = () =>
          db.$transaction(async (tx) => {
            await allow(tx, 'fam');
            await tx.$executeRaw(statement);
          });
        expect(await messageOf(allowed)).toContain(REFUSED.variant);
      }
      await unchanged();
    });

    it('a variant is refused also when the family product is committed during the insert', async () => {
      // A test trigger stops the insert before its row is written and its foreign key is checked, after any
      // BEFORE trigger of the migration would have looked for the product.
      await db.$executeRaw`CREATE FUNCTION zz_pause() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN PERFORM pg_advisory_xact_lock(2097); RETURN NEW; END'`;
      const inserted = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      try {
        await db.$executeRaw`CREATE TRIGGER zz_pause BEFORE INSERT ON product_variants
          FOR EACH ROW EXECUTE FUNCTION zz_pause()`;
        const holding = single.$transaction(
          async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(2097)`;
            await allow(tx, 'fam');
            await tx.$executeRaw`INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "familyId", "updatedAt")
              VALUES ('fresh', 'x', 'x', '', 'home', false, 'fam', now())`;
            inserted.resolve();
            await release.promise;
          },
          { timeout: 20_000 }
        );
        await inserted.promise;
        const adding = messageOf(
          () => db.$executeRaw`INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "updatedAt")
            VALUES ('v', 'v', 'v', '', 'fresh', now())`
        );
        await waitForLocks(1);
        release.resolve();
        await holding;
        expect(await adding).toContain(REFUSED.variant);
      } finally {
        release.resolve();
        await db.$executeRaw`DROP FUNCTION zz_pause() CASCADE`;
      }
    });

    it('db-transfer replaces the catalogue around it', { timeout: 60_000 }, async () => {
      const work = mkdtempSync(join(tmpdir(), 'age-2097-'));
      let target = '';
      try {
        const init = await script('scripts/db-target.ts', ['init']);
        expect(init.output.trim(), 'PostgreSQL 17 tools must be in PATH').toMatch(
          /^cm-local-[a-zA-Z0-9]{6}$/
        );
        target = init.output.trim();
        const env = { CLICKMOJI_LOCAL_TARGET: target };
        const migrations = join(process.cwd(), 'prisma/migrations');
        const sql = readdirSync(migrations, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map(({ name }) => readFileSync(join(migrations, name, 'migration.sql'), 'utf8'))
          .join('\n');
        const seed = join(work, 'seed.sql');
        writeFileSync(
          seed,
          `${sql}
          INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
            VALUES ('fruit', 'Фрукты', 'Fruit', '', 1, now()), ('home', 'Своё', 'Home', '', 2, now());
          INSERT INTO families (id, name) VALUES ('fam', 'Семья');
          BEGIN;
          SET LOCAL clickmoji.family_product_write = 'fam';
          INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "familyId", "updatedAt")
            VALUES ('fam-jam', 'Варенье', 'Jam', '', 'home', false, 'fam', now());
          COMMIT;`
        );
        const psql = (...args: string[]) =>
          script('scripts/db-target.ts', ['psql', '-qAt', '-v', 'ON_ERROR_STOP=1', ...args], {
            env,
          });
        const seeded = await psql('-f', seed);
        expect(seeded.status, seeded.output).toBe(0);
        const rows = () =>
          psql(
            '-c',
            'SELECT to_jsonb(p) FROM products p',
            '-c',
            'SELECT to_jsonb(c) FROM categories c ORDER BY id'
          );
        const held = await rows();
        expect(held.output).toContain('fam-jam');

        const category = (id: string, name: string, order: number) => ({
          id,
          name,
          nameEn: name,
          emoji: '',
          order,
          isCustom: false,
          imageUrl: null,
          products: [] as object[],
        });
        const replace = (...categories: object[]) => {
          writeFileSync(join(work, 'neon-export.json'), JSON.stringify({ categories }));
          return script('scripts/db-transfer.ts', ['import-to-local'], { cwd: work, env });
        };
        // The name of its category is wanted by another one: refused, nothing changed.
        const taken = await replace(category('new', 'Своё', 1));
        expect(taken.output).toContain('would rename a category that a family product uses');
        expect(taken.status).toBe(1);
        expect(await rows()).toEqual(held);

        // A shared product in a list of the family counts as referenced.
        const listed = await psql(
          '-c',
          `INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "updatedAt")
             VALUES ('pear', 'Груша', 'Pear', '', 'fruit', now());
           INSERT INTO family_lists (id, "familyId", name, "updatedAt") VALUES ('l', 'fam', 'x', now());
           INSERT INTO family_items (id, "listId", "productId", "productName", "updatedAt")
             VALUES ('i', 'l', 'pear', 'Груша', now());`
        );
        expect(listed.status, listed.output).toBe(0);
        const withPear = await rows();
        const referenced = await replace(category('veg', 'Овощи', 1));
        expect(referenced.output).toContain('referenced by local lists, family lists');
        expect(await rows()).toEqual(withPear);
        await psql('-c', `DELETE FROM family_items`);

        // Everything else is replaced; its order goes to the category that needs it.
        const replaced = await replace(category('veg', 'Овощи', 1), category('sea', 'Рыба', 2));
        expect(replaced.output).toContain('Catalogue replacement completed');
        const product = held.output.split('\n').find((line) => line.includes('fam-jam'));
        const after = await psql(
          '-c',
          'SELECT to_jsonb(p) FROM products p',
          '-c',
          'SELECT id, name, "order" FROM categories ORDER BY "order"'
        );
        expect(after.output.trim().split('\n')).toEqual([
          product,
          'veg|Овощи|1',
          'sea|Рыба|2',
          'home|Своё|3',
        ]);
      } finally {
        rmSync(work, { recursive: true, force: true });
        if (target) rmSync(join('/tmp', target), { recursive: true, force: true });
      }
    });

    it('the search and the product list do not show it, to a member either', async () => {
      session.userId = 'anna';
      const { GET: search } = await import('@/app/api/search/route');
      const { GET: list } = await import('@/app/api/products/route');
      const found = async (response: Response) => {
        expect(response.status).toBe(200);
        return ids((await response.json()) as Row[]);
      };
      const at = (path: string) => new Request(`http://localhost/api/${path}`);
      expect(await found(await search(at(`search?q=${encodeURIComponent('Печенье')}`)))).toEqual(
        []
      );
      expect(await found(await search(at(`search?q=${encodeURIComponent('Мыло')}`)))).toEqual([
        'soap',
      ]);
      expect(await found(await list(at('products')))).toEqual(['apple', 'soap']);
      expect(await found(await list(at('products?categoryId=home')))).toEqual(['soap']);
    });

    it('ordinary products, variants and categories are written as before', async () => {
      const family = familyOf(before);
      const variants = [
        { id: 'gala', name: 'Гала', nameEn: 'Gala' },
        { name: 'Фуджи', nameEn: 'Fuji' },
      ];
      expect((await put('apple', { name: 'Яблоки', nameEn: 'Apples', variants })).status).toBe(200);
      expect(await db.productVariant.count({ where: { productId: 'apple' } })).toBe(2);

      const { POST: create } = await import('@/app/api/products/route');
      const body = { name: 'Груша', nameEn: 'Pear', categoryId: 'empty', emoji: '' };
      const created = await create(json('POST', body));
      expect(created.status).toBe(200);
      const { id } = (await created.json()) as { id: string };

      const { POST: move } = await import('@/app/api/products/move-category/route');
      const moved = await move(json('POST', { productIds: [id, 'soap'], newCategoryId: 'empty' }));
      expect(await moved.json()).toMatchObject({ success: true, movedCount: 2 });

      const { DELETE: removeProduct } = await import('@/app/api/products/[productId]/route');
      const productParams = Promise.resolve({ productId: 'soap' });
      expect((await removeProduct(json('DELETE'), { params: productParams })).status).toBe(200);

      const { DELETE: removeCategory } = await import('@/app/api/categories/[categoryId]/route');
      const categoryParams = Promise.resolve({ categoryId: 'empty' });
      expect((await removeCategory(json('DELETE'), { params: categoryParams })).status).toBe(200);
      expect(
        (await db.product.findMany({ select: { id: true } })).map((row) => row.id).sort()
      ).toEqual(['apple', 'fam-jam']);
      expect(familyOf(await stateOf())).toEqual(family);
    });
  });

  describe('the setting of the guard', () => {
    const insert = Prisma.sql`INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "familyId", "updatedAt")
      VALUES ('fresh', 'x', 'x', '', 'home', false, 'fam', now())`;
    const update = Prisma.sql`UPDATE products SET name = 'Новое' WHERE id = 'fam-jam'`;
    const remove = Prisma.sql`DELETE FROM products WHERE id = 'fam-jam'`;
    beforeEach(async () => {
      await seedFamily('anna', false);
      await db.$executeRaw`INSERT INTO families (id, name) VALUES ('other', 'Другая')`;
    });

    it.each([
      ['absent', null],
      ['empty', ''],
      ['of another family', 'other'],
    ])('%s refuses an insert, an update and a delete', async (_name, value) => {
      const before = await stateOf();
      for (const statement of [insert, update, remove]) {
        const run = async () => {
          // A new client: on a connection that has used the setting it is empty, never absent again.
          const fresh = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
          try {
            await fresh.$transaction(async (tx) => {
              if (value !== null) await allow(tx, value);
              const [{ current }] = await tx.$queryRaw<{ current: string | null }[]>`
                SELECT current_setting('clickmoji.family_product_write', true) AS current`;
              expect(current).toBe(value);
              await tx.$executeRaw(statement);
            });
          } finally {
            await fresh.$disconnect();
          }
        };
        expect(await messageOf(run)).toContain(REFUSED.product);
      }
      expect(await stateOf()).toEqual(before);
    });

    it('of this family allows them, and is gone in the next transaction of the connection', async () => {
      const connection = async (tx: Prisma.TransactionClient) =>
        (
          await tx.$queryRaw<
            { pid: number; value: string | null }[]
          >`SELECT pg_backend_pid() AS pid,
            current_setting('clickmoji.family_product_write', true) AS value`
        )[0];
      for (const statement of [insert, update, remove]) {
        const { pid } = await single.$transaction(async (tx) => {
          await allow(tx, 'fam');
          expect(await tx.$executeRaw(statement)).toBe(1);
          return connection(tx);
        });
        const next = () =>
          single.$transaction(async (tx) => {
            expect(await connection(tx)).toEqual({ pid, value: '' });
            await tx.$executeRaw`UPDATE products SET name = 'Чужое' WHERE "familyId" = 'fam'`;
          });
        expect(await messageOf(next)).toContain(REFUSED.product);
      }
      expect((await stateOf()).products.map((row) => row.id)).not.toContain('fam-jam');
    });

    it.each([
      [
        'from null',
        `UPDATE products SET "familyId" = 'fam', "isGlobal" = false WHERE id = 'apple'`,
      ],
      ['to null', `UPDATE products SET "familyId" = NULL WHERE id = 'fam-jam'`],
      ['to another family', `UPDATE products SET "familyId" = 'other' WHERE id = 'fam-jam'`],
    ])('never lets the family of a product change %s', async (_name, sql) => {
      const before = await stateOf();
      for (const value of ['', 'fam', 'other']) {
        const run = () =>
          db.$transaction(async (tx) => {
            await allow(tx, value);
            await tx.$executeRawUnsafe(sql);
          });
        expect(await messageOf(run)).toContain(REFUSED.family);
      }
      expect(await stateOf()).toEqual(before);
    });
  });

  // Until `count` sessions of this database wait for a lock.
  async function waitForLocks(count: number) {
    await expect
      .poll(
        async () =>
          (
            await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`
          )[0].n,
        { timeout: 10_000, interval: 25 }
      )
      .toBe(count);
  }

  describe('allowed departures', () => {
    // As the service of PR B will do it: user row, family row, membership, then the user.
    async function depart(
      client: PrismaClient,
      userId: string,
      how: { actor?: string; reason?: string; deleteUser?: boolean } = {},
      inside: () => Promise<void> = async () => {}
    ) {
      await client.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM families WHERE id = 'fam' FOR UPDATE`;
          await inside();
          if (how.actor) {
            await tx.$executeRaw`SELECT set_config('clickmoji.family_departure_actor', ${how.actor}, true)`;
          }
          if (how.reason) {
            await tx.$executeRaw`SELECT set_config('clickmoji.family_departure_reason', ${how.reason}, true)`;
          }
          await tx.$executeRaw`DELETE FROM family_members WHERE "userId" = ${userId}`;
          const [{ current }] = await tx.$queryRaw<{ current: string | null }[]>`
            SELECT current_setting('clickmoji.family_product_write', true) AS current`;
          expect(current ?? '').toBe('');
          if (how.deleteUser) await tx.$executeRaw`DELETE FROM users WHERE id = ${userId}`;
        },
        { timeout: 20_000 }
      );
    }
    const cases = [
      ['left without settings', {}, 'member_left', null],
      ['left', { actor: 'anna', reason: 'left' }, 'member_left', 'anna'],
      ['removed', { actor: 'boris', reason: 'removed' }, 'member_removed', 'boris'],
      [
        'account deleted by the person',
        { actor: 'anna', reason: 'account_deleted', deleteUser: true },
        'member_account_deleted',
        null,
      ],
      [
        'account deleted by an administrator',
        { actor: 'admin', reason: 'account_deleted', deleteUser: true },
        'member_account_deleted',
        'admin',
      ],
    ] as const;

    it.each(cases)('%s, not the last member', async (_name, how, type, actorId) => {
      const deletesUser = 'deleteUser' in how;
      await seedFamily('anna', false);
      const before = await stateOf();
      const started = Date.now();
      await depart(db, 'anna', how);
      const after = await stateOf();

      const person = deletesUser ? null : 'anna';
      const [event, ...more] = after.family_events.filter(
        (row) => !['e-open', 'e-draft'].includes(row.id as string)
      );
      expect(more).toEqual([]);
      expect(event).toMatchObject({ familyId: 'fam', type, actorId, subjectId: person });
      const at = Date.parse(`${event.createdAt}Z`);
      expect(at).toBeGreaterThan(started - 5_000);
      expect(at).toBeLessThan(Date.now() + 5_000);

      // Everything else, row by row: only what FR-1 names has changed.
      const without = (rows: Row[], ...gone: string[]) =>
        rows.filter((row) => !gone.includes((row.id ?? row.userId) as string));
      const people = ['authorId', 'completedById', 'addedById', 'purchasedById', 'actorId'];
      const anonymous = (rows: Row[]) =>
        rows.map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([key, value]) =>
              deletesUser && people.includes(key) && value === 'anna' ? [key, null] : [key, value]
            )
          )
        );
      expect(after).toEqual({
        ...before,
        users: deletesUser ? without(before.users, 'anna') : before.users,
        families: [{ ...before.families[0], inviteHash: null, inviteUntil: null, revision: 8 }],
        family_members: without(before.family_members, 'anna'),
        family_lists: expect.any(Array),
        family_items: anonymous(without(before.family_items, 'i-draft')),
        family_events: expect.any(Array),
        family_notifications: anonymous(without(before.family_notifications, 'n-member')),
      });
      const byId = (rows: Row[]) => Object.fromEntries(rows.map((row) => [row.id, row]));
      const lists = byId(anonymous(before.family_lists));
      const updatedAt = expect.any(String);
      expect(byId(after.family_lists)).toEqual({
        open: { ...lists.open, assigneeId: null, updatedAt },
        'other-draft': { ...lists['other-draft'], assigneeId: null, updatedAt },
        done: { ...lists.done, assigneeId: deletesUser ? null : 'anna' },
      });
      const events = byId(anonymous(before.family_events));
      expect(byId(without(after.family_events, event.id as string))).toEqual({
        'e-open': events['e-open'],
        'e-draft': { ...events['e-draft'], listId: null },
      });
    });

    it.each(cases)('%s, the last member: the family goes with everything', async (_name, how) => {
      await seedFamily('anna', true);
      const before = await stateOf();
      await depart(db, 'anna', how);
      const after = await stateOf();
      expect(after).toEqual({
        ...before,
        ...Object.fromEntries(FAMILY_TABLES.map((name) => [name, []])),
        products: before.products.filter((row) => row.familyId === null),
        users: 'deleteUser' in how ? before.users.filter((row) => row.id !== 'anna') : before.users,
      });
    });

    it('refuses an unknown reason and changes nothing', async () => {
      await seedFamily('anna', false);
      const before = await stateOf();
      expect(await messageOf(() => depart(db, 'anna', { reason: 'other' }))).toContain(
        'unknown reason of a family departure'
      );
      expect(await stateOf()).toEqual(before);
    });

    it('two members leaving at once without a lock of their own delete the family once', async () => {
      await seedFamily('anna', false);
      const first = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const anna = single.$transaction(
        async (tx) => {
          await tx.$executeRaw`DELETE FROM family_members WHERE "userId" = 'anna'`;
          first.resolve();
          await release.promise;
        },
        { timeout: 20_000 }
      );
      await first.promise;
      const boris = db.$executeRaw`DELETE FROM family_members WHERE "userId" = 'boris'`.then(
        (n) => n
      );
      await waitForLocks(1);
      release.resolve();
      await Promise.all([anna, boris]);
      expect((await stateOf()).families).toEqual([]);
    });

    it('a join that has not committed yet keeps the family of the last member', async () => {
      await seedFamily('anna', true);
      const joined = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const join = single.$transaction(
        async (tx) => {
          await tx.$executeRaw`INSERT INTO family_members ("userId", "familyId") VALUES ('carl', 'fam')`;
          joined.resolve();
          await release.promise;
        },
        { timeout: 20_000 }
      );
      await joined.promise;
      const leave = db.$executeRaw`DELETE FROM family_members WHERE "userId" = 'anna'`.then(
        (n) => n
      );
      await waitForLocks(1);
      release.resolve();
      await Promise.all([join, leave]);
      const after = await stateOf();
      expect(after.family_members).toMatchObject([{ userId: 'carl', familyId: 'fam' }]);
      expect(ids(after.family_lists)).toEqual(['done', 'open', 'other-draft']);
      expect(after.products.map((row) => row.id)).toContain('fam-jam');
    });

    it('departures in the lock order user, family do not deadlock with each other', async () => {
      await seedFamily('anna', false);
      const holds = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const deleted = { reason: 'account_deleted', deleteUser: true };
      const anna = depart(single, 'anna', { actor: 'anna', ...deleted }, async () => {
        holds.resolve();
        await release.promise;
      });
      await holds.promise;
      // Boris holds his own user row and waits for the family.
      const boris = depart(db, 'boris', { actor: 'boris', ...deleted });
      await waitForLocks(1);
      release.resolve();
      await Promise.all([anna, boris]);
      const after = await stateOf();
      expect(after.families).toEqual([]);
      expect(after.users.map((row) => row.id)).toEqual(['admin', 'carl']);
    });
  });
});
