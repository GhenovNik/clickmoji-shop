// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { Prisma } from '@prisma/client';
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
vi.mock('@/lib/email', () => {
  const refuse = async () => {
    throw new Error('mail refused');
  };
  return {
    isEmailVerificationRequired: () => true,
    sendVerificationEmail: refuse,
    sendPasswordResetEmail: refuse,
  };
});
vi.mock('uploadthing/server', () => ({
  UTApi: class {
    uploadFiles = async () => ({ data: { ufsUrl: 'https://utfs.io/f/synthetic' }, error: null });
  },
}));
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
  /** 500 without it. */
  status?: number;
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
    answers: { $queryRaw: [{ id: 'p1' }] },
    body: PRODUCT,
  },
  {
    route: 'DELETE products/[productId]',
    what: 'Error deleting product:',
    at: 'product.delete',
    error: failed('deleteProductFailed'),
    answers: { $queryRaw: [{ id: 'p1' }], 'product.findFirst': null },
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
    answers: { $queryRaw: [{ id: 'home' }], 'product.count': 0 },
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
  // The token of the mail is a query too, and not an error of the mail.
  {
    route: 'POST auth/register',
    what: 'Verification token error:',
    at: 'emailVerificationToken.deleteMany',
    error: 'api.auth.verificationEmailFailed',
    status: 503,
    body: { email: 'new@example.test', password: 'Shopping-2098' },
    answers: { 'user.create': { id: 'new' }, $queryRaw: [], 'user.findUnique': null },
  },
  {
    route: 'POST auth/forgot-password',
    what: 'Forgot password error:',
    at: '$queryRaw',
    error: 'api.auth.emailSendFailed',
    body: { email: 'a@example.test' },
  },
  {
    route: 'POST auth/resend',
    what: 'Resend verification error:',
    at: '$queryRaw',
    error: 'api.auth.emailSendFailed',
    body: { email: 'a@example.test' },
  },
  {
    route: 'POST auth/guest',
    what: 'Guest session creation error:',
    at: 'user.create',
    error: failed('guestSessionFailed'),
    answers: { 'user.findUnique': null },
  },
  {
    route: 'GET categories',
    what: 'Error fetching categories:',
    at: 'category.findMany',
    error: failed('fetchCategoriesFailed'),
  },
  {
    route: 'POST categories',
    what: 'Error creating category:',
    at: '$executeRaw',
    error: failed('createCategoryFailed'),
    body: { name: 'Home', nameEn: 'Home', order: 1, imageUrl: 'https://utfs.io/f/home.webp' },
  },
  {
    route: 'PUT categories/[categoryId]',
    what: 'Error updating category:',
    at: 'category.update',
    error: failed('updateCategoryFailed'),
    body: { imageUrl: 'https://utfs.io/f/home.webp' },
  },
  {
    route: 'GET emoji/library',
    what: 'Error searching emoji library:',
    at: 'emojiLibraryItem.findMany',
    error: failed('searchLibraryFailed'),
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
    if (testCase.at === '$queryRaw' && testCase.route === 'POST auth/register') {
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
    expect([response.status, await response.json()]).toEqual([
      testCase.status ?? 500,
      { error: t(testCase.error) },
    ]);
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

it('the library keeps an upload whose record fails, and writes no text of the error', async () => {
  const { recordEmojiLibraryItem } = await import('@/lib/services/emoji-library');
  const item = { imageUrl: ADDRESS, name: 'Jam', source: 'upload' } as const;
  expect(await recordEmojiLibraryItem(item)).toBeNull();
  expect(written.map(({ parts }) => parts)).toEqual([
    [
      'Failed to record emoji library item:',
      { errorName: 'PrismaClientKnownRequestError', code: 'P2002' },
    ],
  ]);
});

// A refusal of the mail has to be told from a failure of the database.
it.each([
  ['POST auth/register', 503, 'Verification email error:'],
  ['POST auth/forgot-password', 200, 'Password reset email was not sent:'],
  ['POST auth/resend', 200, 'Verification email was not resent:'],
])('%s keeps the words of the mail module', async (route, status, what) => {
  const user = { id: 'u1', email: 'a@example.test', emailVerified: null, isGuest: false };
  Object.assign(world.answers, {
    // Registration first looks for a person with this address.
    $queryRaw: route === 'POST auth/register' ? [] : [user],
    'user.create': user,
    'user.findUnique': null,
    'emailVerificationToken.deleteMany': {},
    'emailVerificationToken.create': {},
    'passwordResetToken.deleteMany': {},
    'passwordResetToken.create': {},
  });
  const body = { email: user.email, password: 'Shopping-2098' };
  const response = await send({ route, body } as Case);
  expect(response.status).toBe(status);
  expect(written.map(({ parts }) => parts)).toEqual([[what, 'mail refused']]);
});
