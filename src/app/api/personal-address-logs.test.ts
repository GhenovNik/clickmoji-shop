// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { Prisma } from '@prisma/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiMessageKey } from '@/lib/api-messages';
import { getServerTranslator } from '@/lib/auth-security';

// AGE-2098, INV-2: the text of a database error can quote the row, and so the address of a personal
// picture. Every route that reads or writes such a row, or deletes a person, writes down only the class
// and the code. The database here is a fake that fails with the address in every part of its error.

const ADDRESS = `/api/personal-emoji/${randomBytes(32).toString('base64url')}`;
const TEXT = 'synthetic text of a query';

const world = vi.hoisted(() => ({
  /** Answers before the failure, by `model.operation`. Everything else fails. */
  answers: {} as Record<string, unknown>,
  failed: [] as string[],
  failure: (() => undefined) as () => unknown,
}));

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  auth: async () => ({
    sessionIssuedAt: Math.floor(Date.now() / 1000) + 60,
    user: { id: 'owner', role: 'ADMIN', isGuest: false },
  }),
}));
vi.mock('@/lib/auth-security', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 1, resetAt: 0 }),
}));
vi.mock('@/lib/email', () => ({
  isEmailVerificationRequired: () => true,
  sendVerificationEmail: async () => {
    throw new Error('mail refused');
  },
}));
vi.mock('@/lib/auth-tokens', () => ({ createEmailVerificationToken: async () => 'proof' }));
// For scripts/guest-cleanup.ts, which makes its own client.
vi.mock('dotenv/config', () => ({}));
vi.mock('@/lib/prisma-adapter', () => ({ createPrismaPgAdapter: () => ({}) }));
vi.mock('@/lib/guest-cleanup', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  cleanupInactiveGuests: async () => {
    throw world.failure();
  },
}));
vi.mock('@prisma/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PrismaClient: class {
    $disconnect = async () => undefined;
  },
}));
vi.mock('uploadthing/server', () => ({ UTApi: class {} }));
vi.mock('@/lib/prisma', () => {
  const operation = async (key: string) => {
    if (key in world.answers) return world.answers[key];
    world.failed.push(key);
    throw world.failure();
  };
  const client: unknown = new Proxy(
    {},
    {
      get: (_target, model) => {
        if (model === '$transaction') {
          return (run: unknown) =>
            typeof run === 'function' ? run(client) : Promise.all(run as Promise<unknown>[]);
        }
        const name = String(model);
        if (name.startsWith('$')) return () => operation(name);
        return new Proxy({}, { get: (_model, call) => () => operation(`${name}.${String(call)}`) });
      },
    }
  );
  return { prisma: client };
});

function databaseError() {
  const error = new Prisma.PrismaClientKnownRequestError(`${TEXT} ${ADDRESS}`, {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: [ADDRESS], driverAdapterError: { message: `${TEXT} ${ADDRESS}` } },
  });
  error.cause = new Error(`${TEXT} ${ADDRESS}`, { cause: { row: { imageUrl: ADDRESS } } });
  return error;
}

const OWNER = {
  id: 'owner',
  role: 'ADMIN',
  isGuest: false,
  createdAt: new Date(0),
  guestLastActiveAt: null,
};
/** Records everything that any method of the console is given, down to the last nested value. */
function readConsole() {
  const written: { method: string; parts: unknown[]; text: string }[] = [];
  for (const method of Object.keys(console) as (keyof Console)[]) {
    if (typeof console[method] !== 'function' || method === ('Console' as string)) continue;
    vi.spyOn(console, method as 'error').mockImplementation((...parts: unknown[]) => {
      const text = inspect(parts, { depth: Infinity, showHidden: true, maxStringLength: null });
      written.push({ method, parts, text });
    });
  }
  return written;
}
let written: ReturnType<typeof readConsole>;

beforeEach(() => {
  world.answers = { 'user.findUnique': OWNER };
  world.failed = [];
  world.failure = databaseError;
  vi.stubEnv('ADMIN_OWNER_ID', 'owner');
  vi.stubEnv('AUTH_SECRET', 'synthetic-secret');
  written = readConsole();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const ROUTES = import.meta.glob<Record<string, (...args: unknown[]) => Promise<Response>>>(
  './**/route.ts'
);
const PRODUCT = { name: 'Jam', nameEn: 'Jam', categoryId: 'home' };
const t = getServerTranslator('en');

type Case = {
  route: string;
  /** The first line of the record. */
  what: string;
  /** The query that fails. */
  at: string;
  /** The key of the answer to the person. */
  error: Parameters<typeof t>[0];
  body?: object;
  query?: string;
  answers?: Record<string, unknown>;
};
const failed = (key: ApiMessageKey) => `api.errors.${key}` as const;

const CASES: Case[] = [
  {
    route: 'GET products',
    what: 'Error fetching products:',
    at: 'product.findMany',
    error: failed('fetchProductsFailed'),
  },
  {
    route: 'GET products',
    what: 'Error fetching products:',
    at: 'product.findMany',
    error: failed('fetchProductsFailed'),
    query: 'categoryId=home',
  },
  {
    route: 'POST products',
    what: 'Error creating product:',
    at: 'product.create',
    error: failed('createProductFailed'),
    body: PRODUCT,
  },
  {
    route: 'PUT products/[productId]',
    what: 'Error updating product:',
    at: 'product.update',
    error: failed('updateProductFailed'),
    body: PRODUCT,
  },
  {
    route: 'DELETE products/[productId]',
    what: 'Error deleting product:',
    at: 'product.delete',
    error: failed('deleteProductFailed'),
    answers: { $queryRaw: [], 'product.findUnique': null },
  },
  {
    route: 'POST products/move-category',
    what: 'Error moving products to new category:',
    at: 'product.updateMany',
    error: failed('moveProductsFailed'),
    body: { productIds: ['p1'], newCategoryId: 'home' },
    answers: { 'category.findUnique': { id: 'home', name: 'Home' } },
  },
  {
    route: 'GET search',
    what: 'Error searching products:',
    at: '$queryRaw',
    error: failed('searchProductsFailed'),
    query: 'q=jam',
  },
  {
    route: 'GET favorites',
    what: 'Error fetching favorites:',
    at: 'favorite.findMany',
    error: failed('fetchFavoritesFailed'),
  },
  {
    route: 'POST favorites',
    what: 'Error adding to favorites:',
    at: 'product.findFirst',
    error: failed('addFavoriteFailed'),
    body: { productId: 'p1' },
  },
  {
    route: 'DELETE favorites',
    what: 'Error removing from favorites:',
    at: 'favorite.delete',
    error: failed('removeFavoriteFailed'),
    query: 'productId=p1',
  },
  {
    route: 'GET history',
    what: 'Error fetching history:',
    at: 'listHistory.findMany',
    error: failed('fetchHistoryFailed'),
  },
  {
    route: 'POST history',
    what: 'Error completing list:',
    at: 'item.findMany',
    error: failed('completeListFailed'),
    body: { listId: 'l1' },
    answers: { $queryRaw: [{ id: 'l1' }] },
  },
  {
    route: 'DELETE history/[historyId]',
    what: 'Error deleting history:',
    at: 'listHistory.delete',
    error: failed('deleteHistoryFailed'),
    answers: { 'listHistory.findUnique': { id: 'h1', userId: 'owner' } },
  },
  {
    route: 'POST history/[historyId]/restore',
    what: 'Error restoring history:',
    at: 'listHistory.findUnique',
    error: failed('restoreHistoryFailed'),
    body: {},
  },
  {
    route: 'GET lists',
    what: 'Error fetching lists:',
    at: 'list.findMany',
    error: failed('fetchListsFailed'),
  },
  {
    route: 'POST lists',
    what: 'Error creating list:',
    at: 'list.create',
    error: failed('createListFailed'),
    body: { name: 'Home' },
  },
  {
    route: 'POST lists/init',
    what: 'Error initializing lists:',
    at: '$queryRaw',
    error: failed('initListsFailed'),
  },
  {
    route: 'GET lists/[listId]',
    what: 'Error fetching list:',
    at: 'list.findFirst',
    error: failed('fetchListFailed'),
  },
  {
    route: 'PUT lists/[listId]',
    what: 'Error updating list:',
    at: 'list.findFirst',
    error: failed('updateListFailed'),
    body: { name: 'Home' },
  },
  {
    route: 'DELETE lists/[listId]',
    what: 'Error deleting list:',
    at: 'list.delete',
    error: failed('deleteListFailed'),
    answers: { 'list.findFirst': { id: 'l1', isActive: false } },
  },
  {
    route: 'POST lists/[listId]/items',
    what: 'Error adding items to list:',
    at: 'product.findMany',
    error: failed('addItemsFailed'),
    body: { items: [{ productId: 'p1' }] },
    answers: { 'list.findUnique': { id: 'l1', userId: 'owner' } },
  },
  {
    route: 'PUT lists/[listId]/items/[itemId]',
    what: 'Error updating item:',
    at: 'item.update',
    error: failed('updateItemFailed'),
    body: { isPurchased: true },
    answers: {
      $queryRaw: [{ id: 'l1' }],
      'item.findFirst': { id: 'i1', isPurchased: false },
    },
  },
  {
    route: 'DELETE lists/[listId]/items/[itemId]',
    what: 'Error deleting item:',
    at: 'item.deleteMany',
    error: failed('deleteItemFailed'),
    answers: { $queryRaw: [{ id: 'l1' }] },
  },
  {
    route: 'DELETE categories/[categoryId]',
    what: 'Error deleting category:',
    at: 'category.delete',
    error: failed('deleteCategoryFailed'),
    answers: { 'product.count': 0 },
  },
  {
    route: 'DELETE emoji/delete',
    what: 'Error deleting emoji:',
    at: '$executeRaw',
    error: failed('deleteImageFailed'),
    body: { imageUrl: `https://utfs.io/f/${'k'.repeat(40)}` },
  },
  {
    route: 'DELETE users/[userId]',
    what: 'Error deleting user:',
    at: '$queryRaw',
    error: failed('deleteUserFailed'),
  },
  {
    // The mail is refused, and then the deletion of the new account fails.
    route: 'POST auth/register',
    what: 'Registration error:',
    at: '$queryRaw',
    error: 'api.auth.registrationFailed',
    body: { email: 'new@example.test', password: 'Shopping-2098' },
    answers: { 'user.create': { id: 'new' } },
  },
];

const send = async ({ route, body, query = '' }: Case) => {
  const [method, file] = route.split(' ');
  const handler = (await ROUTES[`./${file}/route.ts`]())[method];
  const params = {
    userId: 'u1',
    productId: 'p1',
    listId: 'l1',
    itemId: 'i1',
    historyId: 'h1',
    categoryId: 'c1',
  };
  return handler(
    new Request(`http://localhost:3000/api/${file}?${query}`, {
      method,
      headers: { cookie: 'NEXT_LOCALE=en', 'content-type': 'application/json' },
      ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }),
    }),
    { params: Promise.resolve(params) }
  );
};

describe('a database error with a personal address in it (AGE-2098, INV-2)', () => {
  it.each(CASES)('$route: $at', async (testCase) => {
    Object.assign(world.answers, testCase.answers);
    if (testCase.route === 'POST auth/register') {
      // The search for the same address finds nobody; the lock of the deletion is what fails.
      let reads = 0;
      Object.defineProperty(world.answers, '$queryRaw', {
        get: () => {
          if (reads++) {
            world.failed.push('$queryRaw');
            throw databaseError();
          }
          return [];
        },
      });
    }
    const response = await send(testCase);
    expect([response.status, await response.json()]).toEqual([500, { error: t(testCase.error) }]);
    expect(world.failed).toContain(testCase.at);

    const all = written.map(({ text }) => text).join('\n');
    expect(all).not.toContain(ADDRESS);
    expect(all).not.toContain(TEXT);
    expect(written.filter(({ parts }) => parts[0] === testCase.what)).toEqual([
      expect.objectContaining({
        method: 'error',
        parts: [testCase.what, { errorName: 'PrismaClientKnownRequestError', code: 'P2002' }],
      }),
    ]);
  });
});

describe('the deletion of old guests (AGE-2098, INV-2)', () => {
  const script = async (...args: string[]) => {
    const { argv, exitCode } = process;
    vi.resetModules();
    try {
      process.argv = ['node', 'guest-cleanup.ts', ...args];
      process.exitCode = undefined;
      await import('../../../scripts/guest-cleanup');
      await vi.waitFor(() => expect(process.exitCode).toBe(1));
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
    }
    return written.map(({ parts }) => parts);
  };

  it('fails with the class and the code of a database error only', async () => {
    expect(await script()).toEqual([
      ['Guest cleanup failed:', { errorName: 'PrismaClientKnownRequestError', code: 'P2002' }],
    ]);
  });

  it('still tells the operator what is wrong with the arguments', async () => {
    expect(await script('--days')).toEqual([['Guest cleanup failed:', 'Unknown argument: --days']]);
  });
});

/** Turns an error into something without its text. */
const SAFE = [
  'logFailure',
  'safeErrorName',
  'safeErrorCode',
  'textAiErrorCode',
  'textAiErrorLog',
  'summarizeEmojiGenerationFailure',
];
/** The errors that still go into the console as they are, and why no personal address is in them. */
const RAW: Record<string, [number, string]> = {
  'src/app/api/auth/forgot-password/route.ts': [2, 'reads the email and tokens of a person only'],
  'src/app/api/auth/resend/route.ts': [2, 'reads the email and tokens of a person only'],
  'src/app/api/auth/guest/route.ts': [1, 'creates a person with empty lists; deletes nobody'],
  'src/app/api/auth/register/route.ts': [2, 'the error of the token and the mail, no product'],
  'src/app/api/categories/route.ts': [2, 'reads and writes categories; products are only counted'],
  'src/app/api/categories/[categoryId]/route.ts': [1, 'PUT writes the row of a category only'],
  'src/app/api/emoji/library/route.ts': [1, 'reads the library, which has no personal picture'],
  'src/app/api/emoji/search/route.ts': [1, 'reads the library, which has no personal picture'],
  'src/app/api/emoji/upload/route.ts': [1, 'stores a file of the administrator'],
  'src/lib/ai-quota.ts': [1, 'the names of settings, from an error of our own'],
  'src/lib/image-ai-call.ts': [1, 'the names of settings, from an error of our own'],
  'src/lib/services/google-text-generation.ts': [
    1,
    'the name of a setting, from an error of our own',
  ],
  'src/lib/refresh-query-cache.ts': [1, 'the console of the browser'],
  'src/lib/services/emoji-library.ts': [1, 'writes the library, which has no personal picture'],
  'scripts/guest-cleanup.ts': [1, 'the arguments and the connection setting, before any query'],
};

/** The uses of a caught error among the arguments of a method of the console. */
function rawErrorsIn(source: string) {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const holds = (node: ts.Node, caught: Set<string>): boolean => {
    if (ts.isCallExpression(node) && SAFE.includes(node.expression.getText())) return false;
    if (ts.isIdentifier(node)) {
      const isName = ts.isPropertyAssignment(node.parent) && node.parent.name === node;
      if (!isName && caught.has(node.text)) return true;
    }
    return ts.forEachChild(node, (child) => holds(child, caught) || undefined) ?? false;
  };
  const visit = (node: ts.Node, caught: Set<string>) => {
    let known = caught;
    const add = (name: ts.Node | undefined) => {
      if (name) known = new Set([...known, name.getText()]);
    };
    if (ts.isCatchClause(node)) add(node.variableDeclaration?.name);
    // A helper that is handed the error: `(error: unknown)`.
    if (ts.isFunctionLike(node)) {
      for (const { name, type } of node.parameters) {
        if (type?.kind === ts.SyntaxKind.UnknownKeyword) add(name);
      }
    }
    // The callback of a `.catch(...)` too.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch'
    ) {
      const [callback] = node.arguments;
      if (callback && ts.isArrowFunction(callback)) add(callback.parameters[0]?.name);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.getText().startsWith('console.') &&
      node.arguments.some((argument) => holds(argument, known))
    ) {
      found.push(node.getText());
    }
    ts.forEachChild(node, (child) => visit(child, known));
  };
  visit(file, new Set());
  return found;
}

describe('no raw error goes back into the log of the server (AGE-2098, INV-2)', () => {
  const files = ['src/app/api', 'src/lib']
    .flatMap((root) =>
      readdirSync(root, { recursive: true, encoding: 'utf8' }).map((name) => path.join(root, name))
    )
    .filter((name) => /\.ts$/.test(name) && !/\.test\.ts$/.test(name))
    .concat('scripts/guest-cleanup.ts');

  it('only the places with a reason write an error as it is', () => {
    const counted = files.flatMap((name) => {
      const count = rawErrorsIn(readFileSync(name, 'utf8')).length;
      return count ? [[name, count]] : [];
    });
    const allowed = Object.entries(RAW).map(([name, [count]]) => [name, count]);
    expect(Object.fromEntries(counted)).toEqual(Object.fromEntries(allowed));
  });

  it.each([
    "try { a() } catch (error) { console.error('Failed:', error); }",
    'try { a() } catch (reason) { console.warn(`Failed: ${reason}`); }',
    "try { a() } catch (error) { console.log('Failed:', error.message); }",
    "try { a() } catch (error) { console.error('Failed:', { cause: error.cause }); }",
    "a().catch((error) => { console.error('Failed:', error); });",
    "function log(error: unknown) { console.error('Failed:', error); }",
  ])('finds %s', (source) => expect(rawErrorsIn(source)).toHaveLength(1));

  it.each([
    "try { a() } catch (error) { logFailure('Failed:', error); }",
    "try { a() } catch (error) { console.error('Failed:', { code: safeErrorCode(error) }); }",
    "try { a() } catch (error) { console.error('Failed:', { error: 'text' }); }",
  ])('lets %s pass', (source) => expect(rawErrorsIn(source)).toEqual([]));
});
