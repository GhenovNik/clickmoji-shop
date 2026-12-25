// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { decode, encode } from 'next-auth/jwt';
import { ownRows, type OwnRows } from '@/test/own-rows';

// A guest shops with one reusable list (AGE-2113): the real routes, the real session rules and the
// real row locks on a disposable local PostgreSQL. Opt-in like guest-shopping.integration.test.ts:
//   INTEGRATION_DATABASE_URL=postgresql://... npx vitest run src/app/api/guest-one-list

const url = process.env.INTEGRATION_DATABASE_URL;
const isLocal = url ? ['localhost', '127.0.0.1'].includes(new URL(url).hostname) : false;
const SECRET = 'integration-test-auth-secret-2113';
const PASSWORD = 'Shopping-2113';

const browser = vi.hoisted(() => ({ token: null as string | null }));
const mail = vi.hoisted(() => ({ letters: [] as { to: string; text: string }[], refuse: false }));
const limits = vi.hoisted(() => ({ keys: [] as string[] }));
vi.hoisted(() => {
  process.env.AUTH_SECRET = 'integration-test-auth-secret-2113';
  process.env.RESEND_API_KEY = 're_local_fixture';
  process.env.RESEND_FROM_EMAIL = 'no-reply@example.test';
  delete process.env.NEXTAUTH_SECRET;
  delete process.env.FAMILY_LISTS_ENABLED;
});

// The letters stay in this process.
vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async ({ to, text }: { to: string; text: string }) => {
        if (mail.refuse) return { data: null, error: { name: 'fixture_refusal', statusCode: 500 } };
        mail.letters.push({ to, text });
        return { data: { id: 'letter' }, error: null };
      },
    };
  },
}));

// The session of the browser's token through the real callbacks; a rejected token is no session.
vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  return {
    ...actual,
    auth: async () => {
      if (!browser.token) return null;
      const claims = await decode({ token: browser.token, secret: process.env.AUTH_SECRET! });
      if (!claims) return null;
      const { jwt, session } = actual.authOptions.callbacks!;
      try {
        const token = await jwt!({ token: claims } as never);
        return await session!({ session: { user: {} }, token } as never);
      } catch {
        return null;
      }
    },
  };
});

vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return {
    ...actual,
    checkRateLimit: async ({ key }: { key: string }) => {
      limits.keys.push(key);
      return { allowed: true, remaining: 99, resetAt: 0 };
    },
  };
});

vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return {
    prisma: new PrismaClient({
      adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL),
    }),
  };
});

const EMAIL_VERIFICATION = 'AUTH_REQUIRE_EMAIL_VERIFICATION';

describe.skipIf(!url || !isLocal)('a guest with one reusable list on PostgreSQL', () => {
  const suffix = randomUUID().slice(0, 8);
  let db: PrismaClient;
  let rows: OwnRows | undefined;
  let categoryId: string;
  let milk: { id: string; variants: { id: string }[] };
  let bread: { id: string };
  let foreign: { id: string };
  let routes: Awaited<ReturnType<typeof loadRoutes>>;

  const loadRoutes = async () => ({
    guest: await import('@/app/api/auth/guest/route'),
    init: await import('@/app/api/lists/init/route'),
    lists: await import('@/app/api/lists/route'),
    list: await import('@/app/api/lists/[listId]/route'),
    items: await import('@/app/api/lists/[listId]/items/route'),
    item: await import('@/app/api/lists/[listId]/items/[itemId]/route'),
    history: await import('@/app/api/history/route'),
    entry: await import('@/app/api/history/[historyId]/route'),
    restore: await import('@/app/api/history/[historyId]/restore/route'),
    favorites: await import('@/app/api/favorites/route'),
    exported: await import('@/app/api/account/export/route'),
    register: await import('@/app/api/auth/register/route'),
    resend: await import('@/app/api/auth/resend/route'),
    verify: await import('@/app/api/auth/verify/route'),
  });

  beforeAll(async () => {
    const { PrismaClient } = await import('@prisma/client');
    const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
    db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
    rows = ownRows(db);
    await rows.setUp(prepare);
  });

  async function prepare() {
    routes = await loadRoutes();
    const category = await db.category.create({
      data: {
        name: `one-list-${suffix}`,
        nameEn: `one-list-${suffix}`,
        emoji: '🧪',
        order: 3_000_000 + Math.floor(Math.random() * 1_000_000),
      },
    });
    rows!.add('category', category.id);
    categoryId = category.id;
    const product = (name: string, rest: object = {}) => ({
      name: `${name}-${suffix}`,
      nameEn: `${name}-${suffix}`,
      emoji: '🛒',
      categoryId,
      ...rest,
    });
    milk = await db.product.create({
      data: product('Milk', {
        variants: { create: { name: 'Oat', nameEn: 'Oat', emoji: '🌾' } },
      }) as never,
      include: { variants: true },
    });
    bread = await db.product.create({ data: product('Bread') });
    const owner = await person({ isGuest: false });
    foreign = await db.product.create({
      data: product('Secret', { isGlobal: false, createdById: owner.id }),
    });
  }

  afterAll(() => rows?.cleanUp());

  beforeEach(() => {
    browser.token = null;
    mail.letters.length = 0;
    mail.refuse = false;
    limits.keys.length = 0;
    process.env[EMAIL_VERIFICATION] = 'false';
  });
  afterEach(() => {
    delete process.env[EMAIL_VERIFICATION];
  });

  const tokenOf = (user: { id: string; email: string; createdAt: Date }, isGuest: boolean) =>
    encode({
      token: {
        id: user.id,
        sub: user.id,
        role: 'USER',
        email: user.email,
        isGuest,
        sessionIssuedAt: Math.floor(user.createdAt.getTime() / 1000) + 1,
      },
      secret: SECRET,
    });

  async function person({ isGuest, lists = 0 }: { isGuest: boolean; lists?: number }) {
    const user = await db.user.create({
      data: {
        email: isGuest
          ? `guest_${randomUUID()}@guest.clickmoji.invalid`
          : `person-${randomUUID()}@example.test`,
        isGuest,
        emailVerified: isGuest ? null : new Date(),
        guestLastActiveAt: isGuest ? new Date() : null,
        lists: {
          create: Array.from({ length: lists }, (_, index) => ({
            name: `List ${index + 1}`,
            isActive: index === 0,
          })),
        },
      },
      include: { lists: { orderBy: { name: 'asc' } } },
    });
    rows!.add('user', user.id);
    return { ...user, token: await tokenOf(user, isGuest) };
  }

  const request = (path: string, method = 'GET', body?: object, cookie = '') =>
    new Request(`http://localhost:3000${path}`, {
      method,
      headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=en; ${cookie}` },
      ...(body && { body: JSON.stringify(body) }),
    });
  const sessionCookie = (response: Response) =>
    /next-auth\.session-token=([^;]*)/.exec(response.headers.get('set-cookie') ?? '')?.[1];

  async function startGuest() {
    browser.token = null;
    const response = await routes.guest.POST(request('/api/auth/guest', 'POST'));
    expect(response.status).toBe(201);
    const { user } = (await response.json()) as { user: { id: string } };
    rows!.add('user', user.id);
    browser.token = sessionCookie(response)!;
    return { id: user.id, token: browser.token };
  }

  const init = () => routes.init.POST(request('/api/lists/init', 'POST'));
  const createList = () =>
    routes.lists.POST(request('/api/lists', 'POST', { name: 'Second', isActive: true }));
  const listsOf = (userId: string) =>
    db.list.findMany({ where: { userId }, orderBy: { id: 'asc' } });
  const add = (listId: string, items: object[]) =>
    routes.items.POST(request(`/api/lists/${listId}/items`, 'POST', { items }), {
      params: Promise.resolve({ listId }),
    });
  const complete = (listId: string) =>
    routes.history.POST(request('/api/history', 'POST', { listId }));
  const restore = (historyId: string) =>
    routes.restore.POST(request(`/api/history/${historyId}/restore`, 'POST', {}), {
      params: Promise.resolve({ historyId }),
    });
  const removeEntry = (historyId: string) =>
    routes.entry.DELETE(request(`/api/history/${historyId}`, 'DELETE'), {
      params: Promise.resolve({ historyId }),
    });
  const register = (email: string, extra: object = {}) =>
    routes.register.POST(
      request(
        '/api/auth/register',
        'POST',
        { email, password: PASSWORD, name: 'Shopper', ...extra },
        browser.token ? `next-auth.session-token=${browser.token}` : ''
      )
    );

  /** Everything that belongs to a person, without the fields a promotion is there to change. */
  async function belongings(userId: string) {
    const by = { where: { userId }, orderBy: { id: 'asc' } } as const;
    return {
      lists: await db.list.findMany({ ...by, include: { items: { orderBy: { id: 'asc' } } } }),
      history: await db.listHistory.findMany({
        ...by,
        include: { items: { orderBy: { id: 'asc' } } },
      }),
      favorites: await db.favorite.findMany(by),
      variantFavorites: await db.variantFavorite.findMany(by),
      products: await db.product.findMany({
        where: { createdById: userId },
        orderBy: { id: 'asc' },
      }),
      quotas: await db.aiUsageCounter.findMany({ where: { userId } }),
    };
  }

  const waitingForLock = async () => {
    for (let turn = 0; turn < 200; turn += 1) {
      const [{ count }] = await db.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (Number(count) > 0) return;
      await new Promise((done) => setTimeout(done, 20));
    }
    throw new Error('Nobody waits for a lock');
  };

  /** Runs `during` while another transaction holds what `hold` has locked. */
  async function whileLocked(
    hold: (tx: { $executeRawUnsafe: PrismaClient['$executeRawUnsafe'] }) => Promise<unknown>,
    during: () => Promise<void>
  ) {
    await db.$transaction(
      async (tx) => {
        await hold(tx as never);
        await during();
      },
      { timeout: 20_000 }
    );
  }

  describe('one list (AC-1)', () => {
    it('gives a new guest one active list, and no second one by any way', async () => {
      const guest = await startGuest();
      const [main, ...more] = await listsOf(guest.id);
      expect(more).toEqual([]);
      expect(main).toMatchObject({ name: 'Main', isActive: true });

      const answers = await Promise.all([init(), init()]);
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      expect((await createList()).status).toBe(403);

      expect((await add(main.id, [{ productId: milk.id }])).status).toBe(200);
      const entry = (await (await complete(main.id)).json()) as { id: string };
      expect((await restore(entry.id)).status).toBe(403);
      expect(await listsOf(guest.id)).toMatchObject([{ id: main.id, isActive: true }]);
    });

    it.each([
      [5, 5],
      [1, 1],
      [0, 1],
    ])('leaves a present guest with %i lists with %i after two init at once', async (had, has) => {
      const guest = await person({ isGuest: true, lists: had });
      browser.token = guest.token;
      const answers = await Promise.all([init(), init()]);
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      const lists = await listsOf(guest.id);
      expect(lists).toHaveLength(has);
      expect(lists.filter(({ isActive }) => isActive)).toHaveLength(1);
      if (had)
        expect(lists.map(({ id }) => id).sort()).toEqual(guest.lists.map((l) => l.id).sort());
    });

    it('gives one list again after the last one was deleted', async () => {
      const guest = await startGuest();
      const [{ id: listId }] = await listsOf(guest.id);
      const deleted = await routes.list.DELETE(request(`/api/lists/${listId}`, 'DELETE'), {
        params: Promise.resolve({ listId }),
      });
      expect(deleted.status).toBe(200);
      expect(await listsOf(guest.id)).toEqual([]);
      expect(await (await init()).json()).toHaveLength(1);
      expect(await listsOf(guest.id)).toHaveLength(1);
    });

    it('refuses the init of a guest who became an account while it waited for the row', async () => {
      const guest = await person({ isGuest: true });
      browser.token = guest.token;
      let waiting!: Promise<Response>;
      const email = `waited-${suffix}@example.test`;
      await whileLocked(
        (tx) =>
          tx.$executeRawUnsafe(
            `UPDATE users SET "isGuest" = false, email = '${email}' WHERE id = '${guest.id}'`
          ),
        async () => {
          waiting = init();
          await waitingForLock();
        }
      );
      expect((await waiting).status).toBe(401);
      expect(await listsOf(guest.id)).toEqual([]);

      // The new session of the same person is an ordinary account without lists: five, once.
      browser.token = await tokenOf({ ...guest, email }, false);
      const answers = await Promise.all([init(), init()]);
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      expect(await listsOf(guest.id)).toHaveLength(5);
    });

    it('refuses the init of a guest whose row is gone after the wait', async () => {
      const guest = await person({ isGuest: true });
      browser.token = guest.token;
      let waiting!: Promise<Response>;
      await whileLocked(
        // The id comes from the `create` in person(), which has put it into the own rows.
        (tx) => tx.$executeRawUnsafe(`DELETE FROM users WHERE id = '${guest.id}'`),
        async () => {
          waiting = init();
          await waitingForLock();
        }
      );
      expect((await waiting).status).toBe(401);
    });

    it('keeps the one list of an init that came before the promotion', async () => {
      const guest = await person({ isGuest: true });
      browser.token = guest.token;
      let created!: Promise<Response>;
      let registered!: Promise<Response>;
      await whileLocked(
        // The init gets its row lock and stops at the insert; the promotion waits for the init.
        (tx) => tx.$executeRawUnsafe('LOCK TABLE lists IN SHARE MODE'),
        async () => {
          created = init();
          await waitingForLock();
          registered = register(`later-${suffix}@example.test`);
          await new Promise((done) => setTimeout(done, 600));
        }
      );
      expect((await created).status).toBe(200);
      expect((await registered).status).toBe(201);
      expect(await listsOf(guest.id)).toHaveLength(1);

      browser.token = sessionCookie(await registered)!;
      expect((await init()).status).toBe(200);
      expect(await listsOf(guest.id)).toHaveLength(1);
    });

    it('leaves an account as it was: five when it has none, nothing when it has some', async () => {
      const empty = await person({ isGuest: false });
      browser.token = empty.token;
      await Promise.all([init(), init()]);
      expect(await listsOf(empty.id)).toHaveLength(5);
      expect((await createList()).status).toBe(200);
      expect(await listsOf(empty.id)).toHaveLength(6);

      const some = await person({ isGuest: false, lists: 2 });
      browser.token = some.token;
      expect((await init()).status).toBe(200);
      expect(await listsOf(some.id)).toHaveLength(2);
    });

    it('adds no list with the promotion', async () => {
      const guest = await startGuest();
      expect((await register(`promoted-${suffix}@example.test`)).status).toBe(201);
      expect(await listsOf(guest.id)).toHaveLength(1);
    });
  });

  it('refuses the closed methods and changes nothing (AC-2)', async () => {
    const guest = await person({ isGuest: true, lists: 5 });
    browser.token = guest.token;
    await add(guest.lists[0].id, [{ productId: milk.id, note: 'kept' }]);
    const entry = (await (await complete(guest.lists[0].id)).json()) as { id: string };
    await add(guest.lists[1].id, [{ productId: bread.id }]);
    await db.favorite.create({ data: { userId: guest.id, productId: milk.id, usageCount: 3 } });
    const before = await belongings(guest.id);
    const events = await db.funnelEvent.count({ where: { userId: guest.id } });
    limits.keys.length = 0;

    const favorite = (method: string, body?: object, query = '') =>
      request(`/api/favorites${query}`, method, body);
    const answers = {
      create: await createList(),
      history: await routes.history.GET(request('/api/history')),
      removeEntry: await removeEntry(entry.id),
      restore: await restore(entry.id),
      favorites: await routes.favorites.GET(favorite('GET')),
      star: await routes.favorites.POST(favorite('POST', { productId: bread.id })),
      starVariant: await routes.favorites.POST(
        favorite('POST', { variantId: milk.variants[0].id })
      ),
      unstar: await routes.favorites.DELETE(favorite('DELETE', undefined, `?productId=${milk.id}`)),
      exported: await routes.exported.GET(request('/api/account/export')),
    };
    const refusals = Object.fromEntries(
      await Promise.all(
        Object.entries(answers).map(async ([name, response]) => {
          const body = (await response.json()) as { code?: string; error?: string };
          return [name, [response.status, body.code, /account/i.test(body.error ?? '')]];
        })
      )
    );
    expect(refusals).toEqual(
      Object.fromEntries(Object.keys(answers).map((name) => [name, [403, 'GUEST_ACCOUNT', true]]))
    );
    expect(await belongings(guest.id)).toEqual(before);
    expect(await db.funnelEvent.count({ where: { userId: guest.id } })).toBe(events);
    expect(limits.keys).toEqual([]);
  });

  describe('purchases (AC-3, AC-4)', () => {
    it('completes the same list twice', async () => {
      const guest = await startGuest();
      const [{ id: listId }] = await listsOf(guest.id);
      for (const productId of [milk.id, bread.id]) {
        expect((await add(listId, [{ productId }])).status).toBe(200);
        expect((await complete(listId)).status).toBe(200);
        expect(await db.item.count({ where: { listId } })).toBe(0);
      }
      const history = await db.listHistory.findMany({ where: { userId: guest.id } });
      expect(history.map((entry) => entry.listId)).toEqual([listId, listId]);
      expect(await listsOf(guest.id)).toHaveLength(1);
    });

    it('keeps everything of a guest with five lists through a purchase and the registration', async () => {
      const guest = await person({ isGuest: true, lists: 5 });
      browser.token = guest.token;
      const own = await db.product.create({
        data: {
          name: `Own-${suffix}`,
          nameEn: `Own-${suffix}`,
          emoji: '🫙',
          categoryId,
          isGlobal: false,
          createdById: guest.id,
        },
      });
      for (const [index, list] of guest.lists.entries()) {
        await add(list.id, [
          { productId: milk.id, variantId: milk.variants[0].id, note: `note ${index}` },
          { productId: own.id },
        ]);
      }
      const [first, second] = guest.lists;
      await complete(second.id);
      await add(second.id, [{ productId: bread.id, note: 'again' }]);
      const [noted] = await db.item.findMany({ where: { listId: first.id, note: 'note 0' } });
      await db.item.update({ where: { id: noted.id }, data: { isPurchased: true } });
      await db.favorite.create({ data: { userId: guest.id, productId: bread.id } });
      await db.variantFavorite.create({
        data: { userId: guest.id, variantId: milk.variants[0].id },
      });
      const before = await belongings(guest.id);

      expect((await complete(first.id)).status).toBe(200);
      const registered = await register(`five-${suffix}@example.test`);
      expect(registered.status).toBe(201);

      const after = await belongings(guest.id);
      const known = new Set(before.history.map(({ id }) => id));
      const [entry, ...none] = after.history.filter(({ id }) => !known.has(id));
      expect(none).toEqual([]);
      expect(entry.items.map((i) => [i.productId, i.note, i.isPurchased]).sort()).toEqual(
        [
          [milk.id, 'note 0', true],
          [own.id, null, false],
        ].sort()
      );
      expect(after.history.filter(({ id }) => known.has(id))).toEqual(before.history);
      expect(after.lists.find(({ id }) => id === first.id)?.items).toEqual([]);
      const others = ({ lists }: typeof before) => lists.filter(({ id }) => id !== first.id);
      expect(others(after)).toEqual(others(before));
      expect(after.favorites).toEqual(before.favorites);
      expect(after.variantFavorites).toEqual(before.variantFavorites);
      expect(after.products).toEqual(before.products);

      // The account reads at once what the guest could not.
      browser.token = sessionCookie(registered)!;
      const history = await routes.history.GET(request('/api/history'));
      expect(await history.json()).toHaveLength(2);
      const favorites = await routes.favorites.GET(request('/api/favorites'));
      expect(await favorites.json()).toHaveLength(2);
    });

    it('treats old items with a foreign private product as before', async () => {
      const guest = await person({ isGuest: true, lists: 2 });
      browser.token = guest.token;
      const [mixed, hidden] = guest.lists;
      await db.item.createMany({
        data: [
          { listId: mixed.id, productId: foreign.id },
          { listId: mixed.id, productId: milk.id },
          { listId: hidden.id, productId: foreign.id },
        ],
      });
      const entry = (await (await complete(mixed.id)).json()) as { items: { productId: string }[] };
      expect(entry.items.map(({ productId }) => productId)).toEqual([milk.id]);
      expect(await db.item.count({ where: { listId: mixed.id } })).toBe(0);
      expect((await complete(hidden.id)).status).toBe(400);
      expect(await db.item.count({ where: { listId: hidden.id } })).toBe(1);
    });
  });

  describe('registration and its return address (AC-5)', () => {
    const ADDRESS = '/categories/c1/products?listId=l1';
    const letterLink = () => new URL(/https?:\/\/\S+/.exec(mail.letters.at(-1)!.text)![0]);
    const openLetter = async (link: URL) => {
      const answer = await routes.verify.GET(new Request(link));
      const target = new URL(answer.headers.get('location')!);
      return { path: target.pathname, query: Object.fromEntries(target.searchParams) };
    };

    it('takes the address through the letter, the repeated letter and the confirmation', async () => {
      process.env[EMAIL_VERIFICATION] = 'true';
      const guest = await startGuest();
      const [{ id: listId }] = await listsOf(guest.id);
      await add(listId, [{ productId: milk.id, note: 'fresh' }]);
      const before = await belongings(guest.id);
      const email = `letter-${suffix}@example.test`;

      const registered = await register(email, { callbackUrl: ADDRESS });
      expect(registered.status).toBe(201);
      // No session before the confirmation.
      expect(sessionCookie(registered)).toBe('');
      const first = letterLink();
      expect(first.searchParams.get('callbackUrl')).toBe(ADDRESS);
      expect([...first.searchParams.keys()].sort()).toEqual(['callbackUrl', 'email', 'token']);

      const resent = await routes.resend.POST(
        request('/api/auth/resend', 'POST', { email, callbackUrl: ADDRESS })
      );
      expect(resent.status).toBe(200);
      expect(letterLink().searchParams.get('callbackUrl')).toBe(ADDRESS);
      // The first letter is no longer valid, and still says where the person came from.
      expect(await openLetter(first)).toEqual({
        path: '/login',
        query: { verified: 'invalid', callbackUrl: ADDRESS },
      });
      expect(await openLetter(letterLink())).toEqual({
        path: '/login',
        query: { verified: 'true', callbackUrl: ADDRESS },
      });

      expect(await db.user.findUnique({ where: { id: guest.id } })).toMatchObject({
        email,
        isGuest: false,
      });
      expect(await belongings(guest.id)).toEqual(before);
    });

    it.each([
      ['a foreign address', 'https://evil.example/x'],
      ['a protocol-relative address', '//evil.example'],
      ['513 characters', `/${'a'.repeat(512)}`],
      ['no text', { path: '/lists' }],
    ])('leaves %s out of the letter and of the way back', async (_name, callbackUrl) => {
      process.env[EMAIL_VERIFICATION] = 'true';
      await startGuest();
      const email = `bad-${randomUUID()}@example.test`;
      expect((await register(email, { callbackUrl })).status).toBe(201);
      expect(letterLink().searchParams.has('callbackUrl')).toBe(false);
      await routes.resend.POST(request('/api/auth/resend', 'POST', { email, callbackUrl }));
      expect(mail.letters).toHaveLength(2);
      expect(letterLink().searchParams.has('callbackUrl')).toBe(false);

      // A link that somebody changed on the way is checked again.
      const changed = letterLink();
      changed.searchParams.set('callbackUrl', String(callbackUrl));
      expect(await openLetter(changed)).toEqual({ path: '/login', query: { verified: 'true' } });
    });

    it('keeps an address of 512 characters', async () => {
      process.env[EMAIL_VERIFICATION] = 'true';
      await startGuest();
      const callbackUrl = `/${'a'.repeat(511)}`;
      await register(`long-${suffix}@example.test`, { callbackUrl });
      expect(letterLink().searchParams.get('callbackUrl')).toBe(callbackUrl);
      // The letter is opened, so its token does not stay in the database.
      expect((await openLetter(letterLink())).query).toEqual({ verified: 'true', callbackUrl });
    });

    it('answers a repeated letter alike for an unknown person', async () => {
      process.env[EMAIL_VERIFICATION] = 'true';
      await startGuest();
      const email = `known-${suffix}@example.test`;
      await register(email);
      const answer = async (to: string) => {
        const response = await routes.resend.POST(
          request('/api/auth/resend', 'POST', { email: to, callbackUrl: ADDRESS })
        );
        return [response.status, await response.json()];
      };
      expect(await answer(email)).toEqual(await answer(`nobody-${suffix}@example.test`));
      expect((await openLetter(letterLink())).query.verified).toBe('true');
    });

    it('changes nothing for a guest whose registration is refused', async () => {
      const account = await person({ isGuest: false, lists: 1 });
      const guest = await startGuest();
      const [{ id: listId }] = await listsOf(guest.id);
      await add(listId, [{ productId: milk.id }]);
      const before = await belongings(guest.id);
      const users = await db.user.count();

      expect((await register(account.email, { callbackUrl: ADDRESS })).status).toBe(400);
      process.env[EMAIL_VERIFICATION] = 'true';
      mail.refuse = true;
      expect((await register(`undelivered-${suffix}@example.test`)).status).toBe(503);

      expect(await db.user.count()).toBe(users);
      expect(await belongings(guest.id)).toEqual(before);
      expect((await db.user.findUniqueOrThrow({ where: { id: guest.id } })).isGuest).toBe(true);
    });
  });

  it('merges nothing when a guest signs in to an account that exists (AC-6)', async () => {
    const email = `owner-${suffix}@example.test`;
    browser.token = null;
    const created = await register(email);
    const { user: account } = (await created.json()) as { user: { id: string } };
    rows!.add('user', account.id);
    const guest = await person({ isGuest: true, lists: 1 });
    browser.token = guest.token;
    await add(guest.lists[0].id, [{ productId: milk.id }]);
    await complete(guest.lists[0].id);
    await db.favorite.create({ data: { userId: guest.id, productId: milk.id } });
    const before = [await belongings(account.id), await belongings(guest.id)];

    const { authOptions } = await import('@/lib/auth');
    const provider = authOptions.providers[0] as unknown as {
      options: { authorize: (credentials: object) => Promise<{ id: string; email: string }> };
    };
    const signedIn = await provider.options.authorize({ email, password: PASSWORD });
    expect(signedIn.id).toBe(account.id);
    browser.token = await tokenOf(
      await db.user.findUniqueOrThrow({ where: { id: account.id } }),
      false
    );

    const shown = (await (await routes.lists.GET(request('/api/lists'))).json()) as {
      id: string;
    }[];
    expect(shown).toHaveLength(5);
    expect(shown.map(({ id }) => id)).not.toContain(guest.lists[0].id);
    expect(await (await routes.history.GET(request('/api/history'))).json()).toEqual([]);
    expect(await (await routes.favorites.GET(request('/api/favorites'))).json()).toEqual([]);
    expect([await belongings(account.id), await belongings(guest.id)]).toEqual(before);
  });
});
