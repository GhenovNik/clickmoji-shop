// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// AGE-2094 route coverage: every administrator entry point (API route methods, the UploadThing
// middleware, server actions and server pages under /admin) must go through the shared owner
// check. The test does not look for an import: it calls each entry point as another
// non-guest administrator and expects the owner refusal before any other work happens.

const prismaUser = vi.hoisted(() => ({ findUnique: vi.fn() }));
const authMock = vi.hoisted(() => vi.fn());
const unexpected = vi.hoisted(
  () => () =>
    new Proxy(
      {},
      {
        get(_target, property) {
          if (property === 'then') return undefined;
          return () => {
            throw new Error(
              `Unexpected database access before the owner check: ${String(property)}`
            );
          };
        },
      }
    )
);

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  auth: authMock,
}));
vi.mock('@/lib/prisma', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, property) {
        if (property === 'user') {
          return new Proxy(unexpected(), {
            get: (target, key) =>
              key === 'findUnique' ? prismaUser.findUnique : Reflect.get(target, key),
          });
        }
        if (property === 'then') return undefined;
        return unexpected();
      },
    }
  ),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined }));
vi.mock('next-intl/server', () => ({
  getLocale: async () => 'ru',
  getTranslations: async () => (key: string) => key,
}));

import { requireAdmin } from '@/lib/auth-guards';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
type Method = (typeof METHODS)[number];
type Handler = (request: Request, context: unknown) => Promise<Response> | Response;

/**
 * Every API method that requires an administrator. Each one is called below; a method that does
 * not refuse a non-owner administrator fails the test. Keep in step with docs/api.md.
 */
const ADMIN_API_METHODS = [
  'GET /api/admin/funnel',
  'GET /api/admin/products/pending-emoji',
  'POST /api/categories',
  'PUT /api/categories/:categoryId',
  'DELETE /api/categories/:categoryId',
  'DELETE /api/emoji/delete',
  'POST /api/emoji/generate',
  'GET /api/emoji/library',
  'POST /api/emoji/upload',
  'POST /api/products',
  'PUT /api/products/:productId',
  'DELETE /api/products/:productId',
  'POST /api/products/bulk-import',
  'POST /api/products/move-category',
  'GET /api/users',
  'POST /api/users',
  'PUT /api/users/:userId',
  'DELETE /api/users/:userId',
].sort();

/**
 * Route files that read the ADMIN role without being administrator endpoints. Each reason was
 * reviewed for AGE-2094; a new file that reads the role must be added here or be gated.
 */
const ROLE_READS_OUTSIDE_ADMINISTRATION: Record<string, string> = {
  // Product-creation and AI quota rules for an ADMIN role, unchanged by the owner check.
  'products/smart-create/route.ts': 'creation limit for regular accounts',
  // POST/PUT serve the owner of a private product; only the GET queue is administrative.
  'admin/products/pending-emoji/route.ts': 'generated picture enters the shared library',
};

/** Exported server actions: `admin` ones are called below as a non-owner administrator. */
const SERVER_ACTIONS: Record<string, Record<string, 'admin' | 'shopper'>> = {
  'src/app/admin/image-locales/actions.ts': { markMainImage: 'admin' },
  'src/i18n/actions.ts': { setLocale: 'shopper' },
};

const API_ROOT = path.join(process.cwd(), 'src/app/api');
const SRC_ROOT = path.join(process.cwd(), 'src');
const OWNER = 'owner-account';
const OTHER_ADMIN = 'other-admin-account';

function routeFiles() {
  return readdirSync(API_ROOT, { recursive: true, encoding: 'utf8' })
    .filter((file) => path.basename(file) === 'route.ts')
    .map((file) => file.split(path.sep).join('/'))
    .sort();
}

function routeName(file: string) {
  return `/api/${path.posix.dirname(file).replace(/\[(\w+)\]/g, ':$1')}`;
}

async function loadHandlers() {
  const handlers = new Map<string, Handler>();
  for (const file of routeFiles()) {
    const loaded = (await import(path.join(API_ROOT, file))) as Record<string, unknown>;
    for (const method of METHODS) {
      if (typeof loaded[method] === 'function') {
        handlers.set(`${method} ${routeName(file)}`, loaded[method] as Handler);
      }
    }
  }
  return handlers;
}

function signInAdmin(id: string) {
  authMock.mockResolvedValue({
    sessionIssuedAt: Math.floor(Date.UTC(2026, 10, 24) / 1000),
    user: { id, role: 'ADMIN', isGuest: false },
  });
  prismaUser.findUnique.mockResolvedValue({
    id,
    role: 'ADMIN',
    isGuest: false,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    guestLastActiveAt: null,
  });
}

function request(key: string) {
  const [method, route] = key.split(' ');
  const url = `http://localhost${route.replace(/:(\w+)/g, 'fixture-$1')}?q=x`;
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: hasBody ? '{}' : undefined,
  });
}

const context = {
  params: Promise.resolve(new Proxy({}, { get: (_target, key) => `fixture-${String(key)}` })),
};

/** The owner refusal of the shared check, or null when the handler answered something else. */
async function ownerRefusal(handler: Handler, key: string) {
  let response: Response;
  try {
    response = await handler(request(key), context);
  } catch {
    return null;
  }
  if (response.status !== 403) return null;
  const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
  return typeof body?.code === 'string' ? body.code : null;
}

describe('administrator entry points apply the shared owner check (AGE-2094)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('ADMIN_OWNER_ID', OWNER);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('detects a fixture admin method that skips the gate', async () => {
    signInAdmin(OTHER_ADMIN);
    const ungated: Handler = async () => Response.json({ ok: true });
    const gated: Handler = async () => {
      const guard = await requireAdmin();
      return guard instanceof Response ? guard : Response.json({ ok: true });
    };
    expect(await ownerRefusal(ungated, 'POST /api/fixture')).toBeNull();
    expect(await ownerRefusal(gated, 'POST /api/fixture')).toBe('ADMIN_OWNER_MISMATCH');
  });

  it('lists exactly the administrator methods documented in docs/api.md', () => {
    const api = readFileSync(path.join(process.cwd(), 'docs/api.md'), 'utf8');
    const documented = Array.from(
      api.matchAll(/^### `([A-Z|]+) (\/api\/[^\s`]+)`\n+- Auth: ([^\n]*)/gm),
      ([, methods, route, auth]) => ({ methods: methods.split('|'), route, auth })
    ).flatMap(({ methods, route, auth }) => {
      const name = route.replace(/\[\.\.\.(\w+)\]/, '[...$1]');
      if (auth.startsWith('admin for the `productImage` uploader')) return [];
      if (auth.includes('`GET` queue of the same path is for administrators only'))
        return [`GET ${name}`];
      return auth.startsWith('admin') ? methods.map((method) => `${method} ${name}`) : [];
    });
    expect(documented.sort()).toEqual(ADMIN_API_METHODS);
  });

  it('classifies every route file that reads the ADMIN role', () => {
    const unclassified = routeFiles().filter((file) => {
      const source = readFileSync(path.join(API_ROOT, file), 'utf8');
      if (!/requireAdmin|'ADMIN'|"ADMIN"/.test(source)) return false;
      const name = routeName(file);
      const gated = ADMIN_API_METHODS.some((key) => key.endsWith(` ${name}`));
      return !gated && !(file in ROLE_READS_OUTSIDE_ADMINISTRATION);
    });
    expect(unclassified).toEqual([]);
  });

  it.each(ADMIN_API_METHODS)('%s refuses another administrator', async (key) => {
    const handlers = await loadHandlers();
    const handler = handlers.get(key);
    expect(handler, `${key} is not exported`).toBeTypeOf('function');

    signInAdmin(OTHER_ADMIN);
    expect(await ownerRefusal(handler!, key)).toBe('ADMIN_OWNER_MISMATCH');

    vi.stubEnv('ADMIN_OWNER_ID', '');
    expect(await ownerRefusal(handler!, key)).toBe('ADMIN_OWNER_NOT_CONFIGURED');

    // The owner gets past the check, so the refusal above came from the owner rule.
    vi.stubEnv('ADMIN_OWNER_ID', OTHER_ADMIN);
    expect(await ownerRefusal(handler!, key)).toBeNull();
  });

  it('refuses another administrator in the UploadThing productImage middleware', async () => {
    const { ourFileRouter } = await import('./uploadthing/core');
    const routes = Object.entries(ourFileRouter);
    expect(routes.map(([name]) => name)).toEqual(['productImage']);
    const middleware = (ourFileRouter.productImage as unknown as { middleware: Function })
      .middleware as (options: unknown) => Promise<unknown>;

    signInAdmin(OTHER_ADMIN);
    await expect(middleware({ req: request('POST /api/uploadthing') })).rejects.toThrow();
    vi.stubEnv('ADMIN_OWNER_ID', '');
    await expect(middleware({ req: request('POST /api/uploadthing') })).rejects.toThrow();
    vi.stubEnv('ADMIN_OWNER_ID', OTHER_ADMIN);
    await expect(middleware({ req: request('POST /api/uploadthing') })).resolves.toEqual({
      userId: OTHER_ADMIN,
    });
  });

  it('classifies every exported server action', async () => {
    const files = readdirSync(SRC_ROOT, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.(test|spec)\./.test(file))
      .map((file) => `src/${file.split(path.sep).join('/')}`)
      .filter((file) => /^\s*['"]use server['"]/m.test(readFileSync(file, 'utf8')));
    expect(files.sort()).toEqual(Object.keys(SERVER_ACTIONS).sort());
    for (const file of files) {
      const loaded = (await import(path.join(process.cwd(), file))) as Record<string, unknown>;
      const exported = Object.keys(loaded).filter((key) => typeof loaded[key] === 'function');
      expect(exported.sort(), file).toEqual(Object.keys(SERVER_ACTIONS[file]).sort());
    }
  });

  it('refuses another administrator in markMainImage', async () => {
    const { markMainImage } = await import('@/app/admin/image-locales/actions');
    const form = new FormData();
    form.set('label', 'none');
    const call = () =>
      markMainImage(
        'fixture-id',
        'https://utfs.io/f/fixture.webp',
        new Date(Date.UTC(2026, 0, 1)).toISOString(),
        null,
        form
      );

    signInAdmin(OTHER_ADMIN);
    expect(await call()).toBe('forbidden');
    vi.stubEnv('ADMIN_OWNER_ID', '');
    expect(await call()).toBe('forbidden');
    vi.stubEnv('ADMIN_OWNER_ID', OTHER_ADMIN);
    expect(await call()).not.toBe('forbidden');
  });

  it('server pages under /admin render nothing for another administrator', async () => {
    const adminRoot = path.join(SRC_ROOT, 'app/admin');
    const pages = readdirSync(adminRoot, { recursive: true, encoding: 'utf8' })
      .filter((file) => /^(page|layout)\.tsx$/.test(path.basename(file)))
      .map((file) => path.join(adminRoot, file))
      .filter((file) => !/^\s*['"]use client['"]/m.test(readFileSync(file, 'utf8')))
      .sort();
    expect(pages.length).toBeGreaterThan(0);

    for (const file of pages) {
      if (path.basename(file) === 'layout.tsx') continue; // covered by its own test
      const { default: Page } = (await import(file)) as {
        default: () => Promise<unknown>;
      };
      signInAdmin(OTHER_ADMIN);
      vi.stubEnv('ADMIN_OWNER_ID', OWNER);
      // No admin data: the page returns before any database read other than the account row.
      await expect(Page(), path.relative(SRC_ROOT, file)).resolves.toBeNull();
    }
  });
});
