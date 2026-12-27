// @vitest-environment node
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// AGE-2113: what a guest may call. Every exported method of every route has its row here, as in the
// table of docs/guest-shopping.md; a new method without a row fails. The methods that need a session
// are called in every role over a database and a rate limit that record each touch.

type Role = 'guest' | 'visitor' | 'account' | 'promoted' | 'gone';
const world = vi.hoisted(() => ({ touched: [] as string[], limits: [] as string[] }));
/** `promoted` and `gone`: a guest's token whose row is an account now, or is not there. */
const who = vi.hoisted(() => ({ role: 'guest' as Role }));
const NOW = vi.hoisted(() => new Date());

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  auth: async () =>
    who.role === 'visitor'
      ? null
      : {
          sessionIssuedAt: Math.floor(NOW.getTime() / 1000),
          // An old token may even name a role: the row decides.
          user: { id: 'guest-1', role: 'ADMIN', isGuest: who.role !== 'account' },
        },
}));
vi.mock('@/lib/prisma', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, model) =>
        new Proxy(() => undefined, {
          get: (_model, operation) => {
            const key = `${String(model)}.${String(operation)}`;
            if (key === 'user.findUnique') {
              return async () =>
                who.role === 'gone'
                  ? null
                  : {
                      id: 'guest-1',
                      role: who.role === 'guest' ? 'ADMIN' : 'USER',
                      isGuest: who.role === 'guest',
                      createdAt: NOW,
                      guestLastActiveAt: new Date(),
                    };
            }
            return () => {
              world.touched.push(key);
              throw new Error(`Unexpected database access: ${key}`);
            };
          },
          apply: () => {
            world.touched.push(String(model));
            throw new Error(`Unexpected database access: ${String(model)}`);
          },
        }),
    }
  ),
}));
vi.mock('@/lib/auth-security', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkRateLimit: async ({ key }: { key: string }) => {
    world.limits.push(key);
    return { allowed: true, remaining: 1, resetAt: 0 };
  },
}));

/** `closed`: the shared refusal of AGE-2113. The other refusals are older and keep their answers. */
type Row = 'open' | 'closed' | 'refused before' | 'family' | 'administrator' | 'sign-in';

const METHODS_OF_GUEST: Record<string, Row> = {
  'POST /api/lists/init': 'open',
  'GET /api/lists': 'open',
  'GET /api/lists/[listId]': 'open',
  'PUT /api/lists/[listId]': 'open',
  'DELETE /api/lists/[listId]': 'open',
  'POST /api/lists/[listId]/items': 'open',
  'PUT /api/lists/[listId]/items/[itemId]': 'open',
  'DELETE /api/lists/[listId]/items/[itemId]': 'open',
  'POST /api/history': 'open',
  'GET /api/products': 'open',
  'GET /api/search': 'open',
  'GET /api/categories': 'open',
  'GET /api/emoji/search': 'open',
  'GET /api/account': 'open',
  'GET /api/account/photo/[token]': 'open',
  'POST /api/account/password': 'open',
  // A guest has no picture, so every address is an unknown one (404).
  'GET /api/personal-emoji/[token]': 'open',

  // A guest has no own variant, so every id is an unknown one (404).
  'PATCH /api/products/[productId]/variants/[variantId]': 'open',
  'DELETE /api/products/[productId]/variants/[variantId]': 'open',

  'POST /api/lists': 'closed',
  'GET /api/history': 'closed',
  'DELETE /api/history/[historyId]': 'closed',
  'POST /api/history/[historyId]/restore': 'closed',
  'GET /api/favorites': 'closed',
  'POST /api/favorites': 'closed',
  'DELETE /api/favorites': 'closed',
  'GET /api/account/export': 'closed',
  'GET /api/account/products': 'closed',
  'PATCH /api/account/products/[productId]': 'closed',
  'DELETE /api/account/products/[productId]': 'closed',
  'GET /api/personal-emoji': 'closed',
  'POST /api/personal-emoji': 'closed',
  'POST /api/personal-emoji/outcome': 'closed',
  'POST /api/personal-emoji/save': 'closed',

  'POST /api/lists/import-text': 'refused before',
  'POST /api/products/smart-create': 'refused before',
  'POST /api/products/[productId]/variants': 'refused before',
  'POST /api/admin/products/pending-emoji': 'refused before',
  'PUT /api/admin/products/pending-emoji': 'refused before',
  'PATCH /api/account': 'refused before',
  'DELETE /api/account': 'refused before',
  'PUT /api/account/photo': 'refused before',

  'GET /api/family': 'family',
  'POST /api/family': 'family',
  'POST /api/family/invitation': 'family',
  'DELETE /api/family/invitation': 'family',
  'POST /api/family/join': 'family',
  'GET /api/family/journal': 'family',
  'POST /api/family/leave': 'family',
  'GET /api/family/lists': 'family',
  'POST /api/family/lists': 'family',
  'GET /api/family/lists/[listId]': 'family',
  'DELETE /api/family/lists/[listId]': 'family',
  'POST /api/family/lists/[listId]/again': 'family',
  'POST /api/family/lists/[listId]/complete': 'family',
  'POST /api/family/lists/[listId]/import': 'family',
  'POST /api/family/lists/[listId]/items': 'family',
  'PUT /api/family/lists/[listId]/items/[itemId]': 'family',
  'DELETE /api/family/lists/[listId]/items/[itemId]': 'family',
  'POST /api/family/lists/[listId]/products': 'family',
  'POST /api/family/lists/[listId]/publish': 'family',
  'DELETE /api/family/members/[userId]': 'family',
  'GET /api/family/notifications': 'family',
  'POST /api/family/notifications/read': 'family',
  'DELETE /api/family/products/[productId]': 'family',
  'POST /api/family/products/picture': 'family',
  'PUT /api/family/products/picture': 'family',
  'GET /api/family/search': 'family',

  'GET /api/admin/funnel': 'administrator',
  'GET /api/admin/products/pending-emoji': 'administrator',
  'POST /api/categories': 'administrator',
  'PUT /api/categories/[categoryId]': 'administrator',
  'DELETE /api/categories/[categoryId]': 'administrator',
  'DELETE /api/emoji/delete': 'administrator',
  'POST /api/emoji/generate': 'administrator',
  'GET /api/emoji/library': 'administrator',
  'POST /api/emoji/upload': 'administrator',
  'POST /api/products': 'administrator',
  'PUT /api/products/[productId]': 'administrator',
  'DELETE /api/products/[productId]': 'administrator',
  'POST /api/products/bulk-import': 'administrator',
  'POST /api/products/move-category': 'administrator',
  'GET /api/users': 'administrator',
  'POST /api/users': 'administrator',
  'PUT /api/users/[userId]': 'administrator',
  'DELETE /api/users/[userId]': 'administrator',
  // The upload answers for its own protocol; its rights are checked in the handler, called below.
  'GET /api/uploadthing': 'open',
  'POST /api/uploadthing': 'open',

  'POST /api/auth/guest': 'sign-in',
  'POST /api/auth/guest-upgrade': 'sign-in',
  'POST /api/auth/register': 'sign-in',
  'POST /api/auth/resend': 'sign-in',
  'GET /api/auth/verify': 'sign-in',
  'POST /api/auth/forgot-password': 'sign-in',
  'POST /api/auth/reset-password': 'sign-in',
  'GET /api/auth/[...nextauth]': 'sign-in',
  'POST /api/auth/[...nextauth]': 'sign-in',
};

const API_ROOT = path.join(process.cwd(), 'src/app/api');
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
type Handler = (request: Request, context: unknown) => Promise<Response>;

const handlers = new Map<string, Handler>();
for (const file of readdirSync(API_ROOT, { recursive: true, encoding: 'utf8' })) {
  if (!/^route\.[jt]sx?$/.test(path.basename(file))) continue;
  const loaded = (await import(path.join(API_ROOT, file))) as Record<string, Handler>;
  for (const method of HTTP_METHODS) {
    if (loaded[method]) handlers.set(`${method} /api/${path.dirname(file)}`, loaded[method]);
  }
}

const rows = (...wanted: Row[]) =>
  Object.keys(METHODS_OF_GUEST).filter((key) => wanted.includes(METHODS_OF_GUEST[key]));

async function call(key: string, locale: string, body = '{') {
  const [method, route] = key.split(' ');
  const response = await handlers.get(key)!(
    new Request(`http://localhost:3000${route.replace(/[[\].]/g, '')}?q=x&productId=p1`, {
      method,
      headers: { cookie: `NEXT_LOCALE=${locale}`, 'content-type': 'application/json' },
      // Not JSON by default: a method that reads the body before the right cannot answer 401 or 403.
      ...(method !== 'GET' && { body }),
    }),
    { params: Promise.resolve(new Proxy({}, { get: (_t, name) => `fixture-${String(name)}` })) }
  );
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text || '{}') as Record<string, unknown> };
}

beforeEach(() => {
  who.role = 'guest';
  world.touched.length = 0;
  world.limits.length = 0;
  vi.unstubAllEnvs();
  vi.stubEnv('ADMIN_OWNER_ID', 'guest-1');
  // While it is off nobody gets past it, whoever asks: own-variants-switch.integration.test.ts.
  vi.stubEnv('OWN_VARIANTS_ENABLED', '1');
  // While it is off nobody makes a picture: personal-emoji.integration.test.ts.
  vi.stubEnv('PERSONAL_EMOJI_ENABLED', '1');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('the methods of a guest (AGE-2113)', () => {
  it('has a row for every exported method, and no row without a method', () => {
    expect([...handlers.keys()].sort()).toEqual(Object.keys(METHODS_OF_GUEST).sort());
  });

  it.each(rows('closed'))('refuses %s before it reads or spends anything', async (key) => {
    const answers = [];
    for (const locale of ['ru', 'en', 'es']) answers.push(await call(key, locale));
    expect(answers.map(({ status, body }) => [status, body.code])).toEqual(
      answers.map(() => [403, 'GUEST_ACCOUNT'])
    );
    expect(answers.map(({ body }) => body.error)).toEqual([
      'Для этого нужен аккаунт. Создайте его: список сохранится.',
      'You need an account for this. Create one and your list stays with you.',
      'Para esto necesitas una cuenta. Créala y tu lista se conservará.',
    ]);
    expect(world).toEqual({ touched: [], limits: [] });
  });

  // The deletion refuses a guest inside its transaction: account/route.test.ts has that case.
  it.each(rows('refused before', 'administrator').filter((key) => key !== 'DELETE /api/account'))(
    'still refuses %s',
    async (key) => {
      const { status } = await call(key, 'en');
      expect([401, 403]).toContain(status);
      expect(world.touched).toEqual([]);
    }
  );

  it.each(rows('family'))('refuses %s with the family switch off and on', async (key) => {
    vi.stubEnv('FAMILY_LISTS_ENABLED', '');
    expect(await call(key, 'en')).toMatchObject({ status: 503, body: { code: 'FAMILY_OFF' } });
    vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
    expect(await call(key, 'en')).toMatchObject({ status: 403, body: { code: 'GUEST_ACCOUNT' } });
    expect(world.touched).toEqual([]);
  });

  const upload = async () => {
    const { ourFileRouter } = await import('./uploadthing/core');
    expect(Object.keys(ourFileRouter)).toEqual(['productImage']);
    const { middleware } = ourFileRouter.productImage as unknown as {
      middleware: (options: object) => Promise<unknown>;
    };
    return middleware({});
  };

  it('refuses the upload in its handler', async () => {
    await expect(upload()).rejects.toThrow('Unauthorized');
  });

  // Anybody may read the catalogue; the upload and the sign-in have no session guard of this kind.
  const PUBLIC = [
    'GET /api/products',
    'GET /api/search',
    'GET /api/categories',
    'GET /api/emoji/search',
    'GET /api/uploadthing',
    'POST /api/uploadthing',
  ];
  const withSession = rows('open', 'closed', 'refused before', 'family', 'administrator').filter(
    (key) => !PUBLIC.includes(key)
  );

  describe.each(['visitor', 'promoted', 'gone'] as const)('without a valid session: %s', (role) => {
    // The address of a photo or of a personal picture tells nobody whether it exists: an empty 404
    // for everyone without it.
    const status = (key: string) => (/^GET .*\/\[token\]$/.test(key) ? 404 : 401);

    it.each(withSession)('refuses %s and touches nothing', async (key) => {
      who.role = role;
      vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
      expect(await call(key, 'en')).toMatchObject({ status: status(key) });
      expect(world).toEqual({ touched: [], limits: [] });
    });

    it('refuses the upload', async () => {
      who.role = role;
      await expect(upload()).rejects.toThrow('Unauthorized');
    });
  });

  const LET_IN: [Role, string][] = [
    ...withSession
      .filter((key) => METHODS_OF_GUEST[key] === 'open')
      .map((key): [Role, string] => ['guest', key]),
    ...withSession
      .filter((key) => ['open', 'closed', 'refused before'].includes(METHODS_OF_GUEST[key]))
      .map((key): [Role, string] => ['account', key]),
  ];
  // One body that passes the shape checks of all these methods.
  const BODY = JSON.stringify({
    name: 'List',
    productId: 'p1',
    productName: 'Milk',
    listId: 'l1',
    text: 'Milk',
    items: [{ productId: 'p1' }],
    isPurchased: true,
    currentPassword: 'Shopping-2113',
    newPassword: 'Shopping-2114',
    confirmation: 'DELETE',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  it.each(LET_IN)('lets %s past the guard of %s', async (role, key) => {
    who.role = role;
    const { status, body } = await call(key, 'en', BODY);
    // The recording database breaks a method at its first own query: the guard is behind it. Some
    // answer before a query, about the person (200) or the body (400), which a refusal never reads.
    const reached = world.touched.length + world.limits.length > 0;
    // An address that no picture can have is refused without a query.
    if (key === 'GET /api/personal-emoji/[token]') expect(status).toBe(404);
    // A body that is not a form or names no picture is refused without a query as well.
    else if (METHODS_OF_GUEST[key] === 'closed' && !/personal-emoji/.test(key))
      expect(world.touched).not.toEqual([]);
    // Refuses a guest before it reads the body; its 404 is about the scope, which the body lacks.
    else if (/^(POST|PUT) .*\/pending-emoji$/.test(key)) expect(status).toBe(404);
    // The row of the person is read first and tells that a guest has nothing to rename.
    else if (role === 'guest' && /^PATCH .*\/variants\//.test(key)) expect(status).toBe(404);
    else expect(reached || [200, 400].includes(status), `${status}`).toBe(true);
    expect(body.code).not.toBe('GUEST_ACCOUNT');
    expect([401, 403]).not.toContain(status);
  });
});
