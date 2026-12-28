import { AsyncLocalStorage } from 'node:async_hooks';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import bcrypt from 'bcryptjs';
import { vi } from 'vitest';
import { photoPath } from '@/lib/avatars';

// Support for the database tests of the family lists (AGE-2097). They are opt-in and destructive:
// INTEGRATION_DATABASE_URL and DATABASE_URL name one disposable, migrated database on 127.0.0.1
// whose name ends in `_test`. A test file mocks `@/lib/auth` with `authMock` and the mail with
// `mailMock`; everything else is the application as it is.
export const url = process.env.INTEGRATION_DATABASE_URL;
export const PASSWORD = 'Password123';

const caller = new AsyncLocalStorage<{ id: string; isGuest: boolean }>();
/** Runs a request as this person. Two people may be served at the same time. */
export const as = <T>(id: string, run: () => Promise<T>, isGuest = false): Promise<T> =>
  caller.run({ id, isGuest }, run);
/** The real guards run on top of this: only the reading of the cookie is replaced. */
export const authMock = {
  auth: async () => {
    const user = caller.getStore();
    return user ? { user: { ...user }, sessionIssuedAt: Date.now() + 1000 } : null;
  },
};

export const mail = { send: async (_request: { email: string }): Promise<void> => {} };
export const mailMock = async (original: () => Promise<object>) => ({
  ...(await original()),
  isEmailVerificationRequired: () => true,
  sendVerificationEmail: (request: { email: string }) => mail.send(request),
});
/** The limits have tests of their own; here one person is deleted many times. */
export const rateLimitMock = async (original: () => Promise<object>) => ({
  ...(await original()),
  checkRateLimit: async () => ({ allowed: true, resetAt: 0 }),
});

export type Row = Record<string, unknown>;
export type State = Record<string, Row[]>;
export const FAMILY_TABLES = [
  'families',
  'family_members',
  'family_lists',
  'family_items',
  'family_events',
  'family_notifications',
];
const ANSWER_TIMEOUT_MS = 15_000;

/** `target`: the database of a file that makes its own; without it the one of the environment. */
export function openFamilyDatabase(target = url!) {
  const parsed = new URL(target);
  if (parsed.hostname !== '127.0.0.1' || !/^\/[a-z0-9_]+_test$/.test(parsed.pathname)) {
    throw new Error('This destructive fixture requires a disposable *_test database on 127.0.0.1');
  }
  if (process.env.DATABASE_URL !== target) {
    throw new Error('DATABASE_URL must name the database of this fixture');
  }
  // Neither a shared Redis nor a provider may be reached from here.
  for (const name of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'RESEND_API_KEY']) {
    vi.stubEnv(name, '');
  }
  vi.stubEnv('ADMIN_OWNER_ID', 'admin');
  vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: target, max: 8 }) });

  /** Four people without a family, one administrator, a small shared catalogue. */
  async function seedPeople() {
    mail.send = async () => {};
    const hash = await bcrypt.hash(PASSWORD, 4);
    await db.$executeRaw`TRUNCATE TABLE users, categories, families, emoji_library_items,
      email_verification_tokens, password_reset_tokens, funnel_events CASCADE`;
    const person = (id: string) => ({
      id,
      email: `${id}@example.test`,
      name: id[0].toUpperCase() + id.slice(1),
      password: hash,
      image: `/avatars/${id}.webp`,
      emailVerified: new Date(),
    });
    await db.user.createMany({
      data: [
        { ...person('admin'), role: 'ADMIN' as const },
        person('anna'),
        person('boris'),
        person('carl'),
        person('dora'),
      ],
    });
    await db.category.createMany({
      data: [
        { id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', nameEs: 'Fruta', emoji: '', order: 1 },
        { id: 'home', name: 'Дом', nameEn: 'Home', nameEs: 'Casa', emoji: '', order: 2 },
      ],
    });
    const names = ['Яблоко', 'Груша', 'Слива', 'Вишня', 'Дыня', 'Лимон', 'Мыло'];
    const english = ['Apple', 'Pear', 'Plum', 'Cherry', 'Melon', 'Lemon', 'Soap'];
    await db.product.createMany({
      data: english.map((nameEn, index) => ({
        id: nameEn.toLowerCase(),
        name: names[index],
        nameEn,
        nameEs: `${nameEn} ES`,
        emoji: '',
        categoryId: nameEn === 'Soap' ? 'home' : 'fruit',
      })),
    });
    await db.productVariant.createMany({
      data: [
        { id: 'gala', name: 'Гала', nameEn: 'Gala', emoji: '', productId: 'apple' },
        {
          id: 'conference',
          name: 'Конференция',
          nameEn: 'Conference',
          emoji: '',
          productId: 'pear',
        },
      ],
    });
  }

  /** Every row of every table, so a refusal is known to have left nothing behind. */
  async function stateOf(): Promise<State> {
    const tables = await db.$queryRaw<{ name: string }[]>`
      SELECT relname::text AS name FROM pg_class
      WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname <> '_prisma_migrations'
      ORDER BY 1`;
    const state: State = {};
    for (const { name } of tables) {
      const rows = await db.$queryRawUnsafe<{ row: Row }[]>(
        `SELECT to_jsonb(t) AS row FROM "${name}" t ORDER BY to_jsonb(t)::text COLLATE "C"`
      );
      state[name] = rows.map(({ row }) => row);
    }
    return state;
  }
  const familyOf = (state: State): State => ({
    ...Object.fromEntries(FAMILY_TABLES.map((name) => [name, state[name]])),
    products: state.products.filter((row) => row.familyId !== null),
  });

  /** The types and actors of the journal, in the order of writing. */
  const eventsOf = async (familyId?: string) =>
    db.familyEvent.findMany({
      where: { familyId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

  /** An own photo without its upload; returns the path that `User.image` has now. */
  async function givePhoto(userId: string, name = 'photo') {
    const token = `${userId}-${name}`.padEnd(43, 'x');
    const image = photoPath(token);
    const data = { token, bytes: Buffer.from(`bytes of ${userId}-${name}`) };
    await db.userAvatarPhoto.upsert({
      where: { userId },
      create: { userId, ...data },
      update: data,
    });
    await db.user.update({ where: { id: userId }, data: { image } });
    return image;
  }

  /**
   * Starts `read` while another transaction holds the whole table, so the read waits; `change` is
   * committed before it goes on.
   */
  async function whileWaiting<T>(
    table: 'family_events' | 'family_notifications' | 'user_avatar_photos',
    change: (tx: Prisma.TransactionClient) => Promise<unknown>,
    read: () => Promise<T>
  ): Promise<T> {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`);
        await change(tx);
        held.resolve();
        await release.promise;
      },
      { timeout: ANSWER_TIMEOUT_MS * 2 }
    );
    await Promise.race([held.promise, holder]);
    const reading = read();
    try {
      await waitForLocks(1);
    } finally {
      release.resolve();
      await holder;
    }
    return reading;
  }

  /** Waits until this many sessions of the database wait for a lock; never for a time. */
  async function waitForLocks(expected: number | (() => number)) {
    const wanted = typeof expected === 'number' ? () => expected : expected;
    const deadline = Date.now() + ANSWER_TIMEOUT_MS;
    for (;;) {
      const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting === wanted()) return;
      if (Date.now() > deadline) throw new Error(`${waiting} sessions wait, not ${wanted()}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /**
   * Holds one row in a transaction of its own while `queue` starts the requests one after another,
   * each once the previous one waits, or has already answered without needing a lock. The queue of PostgreSQL then decides the order: it is the
   * order of the test. Returns the results in the same order.
   */
  async function inOrder<T extends (() => Promise<unknown>)[]>(
    table: 'families' | 'users' | 'categories' | 'products' | 'product_variants',
    id: string,
    ...queue: T
  ): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(`SELECT id FROM "${table}" WHERE id = $1 FOR UPDATE`, id);
        held.resolve();
        await release.promise;
      },
      { timeout: ANSWER_TIMEOUT_MS * 2 }
    );
    await Promise.race([held.promise, holder]);
    const running: Promise<unknown>[] = [];
    let open = 0;
    try {
      for (const start of queue) {
        const request = start();
        running.push(request);
        open += 1;
        const settle = () => void (open -= 1);
        request.then(settle, settle);
        await waitForLocks(() => open);
      }
    } finally {
      release.resolve();
      await holder;
    }
    return (await Promise.all(running)) as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
  }

  /** A row as the service writes it, with a known id: for tests that are not about its creation. */
  const familyProduct = (familyId: string) =>
    db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${familyId}, true)`;
      await tx.product.create({
        data: {
          id: 'fam-jam',
          name: 'Наше варенье',
          nameEn: 'Our jam',
          emoji: '',
          categoryId: 'home',
          isGlobal: false,
          familyId,
        },
      });
    });

  return {
    db,
    familyProduct,
    seedPeople,
    stateOf,
    familyOf,
    eventsOf,
    givePhoto,
    waitForLocks,
    whileWaiting,
    inOrder,
  };
}

export const request = (
  method: string,
  body?: unknown,
  { path = '/api', headers = {} }: { path?: string; headers?: Record<string, string> } = {}
) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'accept-language': 'en', ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

const answer = async (response: Response) =>
  ({ status: response.status, body: await response.json() }) as {
    status: number;
    // `any`: each test reads the fields of the route it calls.
    body: any;
  };

const params = <T>(value: T) => ({ params: Promise.resolve(value) });

/** The family API as a browser of this person calls it, through the real route handlers. */
export function familyApi(userId: string, membership?: string) {
  const headers = membership ? { 'x-family-membership': membership } : undefined;
  const call = (run: () => Promise<Response>) => as(userId, async () => answer(await run()));
  const req = (method: string, body?: unknown, path?: string) =>
    request(method, body, { headers, path });
  const list = (listId: string) => params({ listId });
  return {
    family: () => call(async () => (await import('@/app/api/family/route')).GET(req('GET'))),
    create: (name: unknown = 'Семья') =>
      call(async () => (await import('@/app/api/family/route')).POST(req('POST', { name }))),
    invite: () =>
      call(async () => (await import('@/app/api/family/invitation/route')).POST(req('POST'))),
    revoke: () =>
      call(async () => (await import('@/app/api/family/invitation/route')).DELETE(req('DELETE'))),
    join: (token: unknown) =>
      call(async () => (await import('@/app/api/family/join/route')).POST(req('POST', { token }))),
    leave: (consent?: unknown) =>
      call(async () =>
        (await import('@/app/api/family/leave/route')).POST(req('POST', { consent }))
      ),
    remove: (memberId: string, consent?: unknown) =>
      call(async () =>
        (await import('@/app/api/family/members/[userId]/route')).DELETE(
          req('DELETE', { consent }),
          params({ userId: memberId })
        )
      ),
    lists: () => call(async () => (await import('@/app/api/family/lists/route')).GET(req('GET'))),
    newList: (name: unknown) =>
      call(async () => (await import('@/app/api/family/lists/route')).POST(req('POST', { name }))),
    list: (listId: string) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/route')).GET(req('GET'), list(listId))
      ),
    deleteList: (listId: string) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/route')).DELETE(req('DELETE'), list(listId))
      ),
    /** Without a second argument the request has no body, as before there was a buyer. */
    publish: (listId: string, assigneeId?: unknown) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/publish/route')).POST(
          req('POST', assigneeId === undefined ? undefined : { assigneeId }),
          list(listId)
        )
      ),
    complete: (listId: string) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/complete/route')).POST(
          req('POST'),
          list(listId)
        )
      ),
    again: (listId: string) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/again/route')).POST(
          req('POST'),
          list(listId)
        )
      ),
    add: (listId: string, ...items: unknown[]) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/items/route')).POST(
          req('POST', { items }),
          list(listId)
        )
      ),
    update: (listId: string, itemId: string, change: object) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/items/[itemId]/route')).PUT(
          req('PUT', change),
          params({ listId, itemId })
        )
      ),
    removeItem: (listId: string, itemId: string) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/items/[itemId]/route')).DELETE(
          req('DELETE'),
          params({ listId, itemId })
        )
      ),
    search: (term: string) =>
      call(async () =>
        (await import('@/app/api/family/search/route')).GET(
          req('GET', undefined, `/api/family/search?q=${encodeURIComponent(term)}&locale=en`)
        )
      ),
    /** One press of the create button of the search of a family list. */
    createProduct: (listId: string, press: object) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/products/route')).POST(
          req('POST', press),
          list(listId)
        )
      ),
    /** One press of the import window of a family list. */
    importText: (listId: string, press: object) =>
      call(async () =>
        (await import('@/app/api/family/lists/[listId]/import/route')).POST(
          req('POST', press),
          list(listId)
        )
      ),
    picture: (method: 'POST' | 'PUT', body: object) =>
      call(async () =>
        (await import('@/app/api/family/products/picture/route'))[method](req(method, body))
      ),
    deleteProduct: (productId: string) =>
      call(async () =>
        (await import('@/app/api/family/products/[productId]/route')).DELETE(
          req('DELETE'),
          params({ productId })
        )
      ),
    notifications: () =>
      call(async () => (await import('@/app/api/family/notifications/route')).GET(req('GET'))),
    markRead: (ids: unknown) =>
      call(async () =>
        (await import('@/app/api/family/notifications/read/route')).POST(req('POST', { ids }))
      ),
    /** The page that begins after `before`, exactly as the address has it. */
    journal: (before?: string) =>
      call(async () =>
        (await import('@/app/api/family/journal/route')).GET(
          req(
            'GET',
            undefined,
            `/api/family/journal${before === undefined ? '' : `?before=${encodeURIComponent(before)}`}`
          )
        )
      ),
    deleteAccount: (familyConsent?: unknown) =>
      call(async () =>
        (await import('@/app/api/account/route')).DELETE(
          req('DELETE', { password: PASSWORD, familyConsent })
        )
      ),
    deleteUser: (targetId: string, familyConsent?: unknown) =>
      call(async () =>
        (await import('@/app/api/users/[userId]/route')).DELETE(
          req('DELETE', familyConsent === undefined ? undefined : { familyConsent }),
          params({ userId: targetId })
        )
      ),
  };
}

/** The picture at `path` for this person; null is a browser without a session. */
export async function photoFor(
  userId: string | null,
  path: string,
  { isGuest = false, headers = {} }: { isGuest?: boolean; headers?: Record<string, string> } = {}
) {
  const { GET } = await import('@/app/api/account/photo/[token]/route');
  const get = () =>
    GET(request('GET', undefined, { path, headers }), params({ token: path.split('/').at(-1)! }));
  const response = await (userId === null ? get() : as(userId, get, isGuest));
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    text: await response.text(),
  };
}

/** A family through the API: the first person starts it, the others join by an invitation each. */
export async function makeFamily(organizer: string, ...others: string[]): Promise<string> {
  const created = await familyApi(organizer).create();
  if (created.status !== 200) throw new Error(JSON.stringify(created));
  for (const id of others) {
    const { body } = await familyApi(organizer).invite();
    const joined = await familyApi(id).join(body.token);
    if (joined.status !== 200) throw new Error(JSON.stringify(joined));
  }
  return created.body.family.id;
}

/** A list of `author` with one item per product id, published unless it stays a draft. */
export async function makeList(
  author: string,
  name: string,
  productIds: string[],
  { publish = true } = {}
): Promise<string> {
  const api = familyApi(author);
  const { body } = await api.newList(name);
  const added = await api.add(body.id, ...productIds.map((productId) => ({ productId })));
  if (added.status !== 200) throw new Error(JSON.stringify(added));
  if (publish) await api.publish(body.id);
  return body.id;
}
