import { NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accountExists,
  decideEdit,
  deleteOwnProduct,
  listOwnProducts,
  ListsChanged,
  ProductSearchError,
  saveEdit,
  UnknownOutcomeError,
} from '@/lib/services/own-products';
import { requireUser } from '@/lib/auth-guards';
import { DELETE, PATCH } from './[productId]/route';
import { GET } from './route';

vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/auth-guards', () => ({ requireUser: vi.fn() }));
vi.mock('@/lib/services/own-products', async (original) => ({
  ...(await original<typeof import('@/lib/services/own-products')>()),
  accountExists: vi.fn(),
  decideEdit: vi.fn(),
  deleteOwnProduct: vi.fn(),
  listOwnProducts: vi.fn(),
  saveEdit: vi.fn(),
}));

// AC-21, INV-2: every answer of the three routes is private and not stored. The rules behind each
// answer are proved on PostgreSQL in products.integration.test.ts.

const signedIn = (isGuest = false) =>
  vi.mocked(requireUser).mockResolvedValue({
    session: { user: { id: 'anna', isGuest } },
  } as never);

const BODY = { updatedAt: new Date(0).toISOString(), name: 'Кефир' };
const request = (method: string, body?: unknown) =>
  new Request('http://localhost/api/account/products', {
    method,
    ...(body !== undefined && {
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
  });

const context = (productId: string) => ({ params: Promise.resolve({ productId }) });
const list = () => GET(request('GET'));
const patch = (body: unknown = BODY, id = 'product1') => PATCH(request('PATCH', body), context(id));
const remove = (id = 'product1') => DELETE(request('DELETE'), context(id));

const product = { id: 'product1' } as never;
const decided = (value: unknown) => vi.mocked(decideEdit).mockResolvedValue(value as never);
const saved = (value: unknown) => {
  decided({ status: 'write' });
  vi.mocked(saveEdit).mockResolvedValue(value as never);
};
const busy = () => Object.assign(new Error('lock'), { code: 'P2034' });

type Case = [name: string, status: number, arrange: () => void, run: () => Promise<Response>];

const refusedAccess = (status: number) => () =>
  vi.mocked(requireUser).mockResolvedValue(NextResponse.json({}, { status }) as never);

const cases: Case[] = [
  ['list', 200, () => vi.mocked(listOwnProducts).mockResolvedValue([]), list],
  ['list, account gone', 401, () => vi.mocked(listOwnProducts).mockResolvedValue(null), list],
  ['list, read failed', 500, () => vi.mocked(listOwnProducts).mockRejectedValue(new Error()), list],
  ...(
    [
      ['list', list],
      ['change', patch],
      ['deletion', remove],
    ] as const
  ).flatMap(([name, run]): Case[] => [
    [`${name}, no sign-in`, 401, refusedAccess(401), () => run()],
    [`${name}, account check failed`, 500, refusedAccess(500), () => run()],
    [`${name}, guest`, 403, () => signedIn(true), () => run()],
  ]),
  ['change', 200, () => saved({ status: 'saved', product }), () => patch()],
  ['repeated change', 200, () => decided({ status: 'same', product }), () => patch()],
  ['body is not JSON', 400, () => {}, () => patch('{')],
  ['body without a change', 400, () => {}, () => patch({ updatedAt: BODY.updatedAt })],
  ['body too large', 413, () => {}, () => patch({ ...BODY, name: 'a'.repeat(100_000) })],
  ['malformed id in a change', 404, () => {}, () => patch(BODY, '../x')],
  [
    'change of no own product',
    404,
    () => {
      decided({ status: 'not-found' });
      vi.mocked(accountExists).mockResolvedValue(true);
    },
    () => patch(),
  ],
  [
    'change, account gone',
    401,
    () => {
      decided({ status: 'not-found' });
      vi.mocked(accountExists).mockResolvedValue(false);
    },
    () => patch(),
  ],
  ['account gone inside the write', 401, () => saved({ status: 'no-account' }), () => patch()],
  ['changed elsewhere', 409, () => decided({ status: 'changed', product }), () => patch()],
  [
    'similar product',
    409,
    () => decided({ status: 'choice', cards: [], canReject: true }),
    () => patch(),
  ],
  ['no such category', 400, () => decided({ status: 'no-category' }), () => patch()],
  ['hourly limit', 429, () => saved({ status: 'limit', resetAt: Date.now() }), () => patch()],
  ['rows are locked', 503, () => vi.mocked(decideEdit).mockRejectedValue(busy()), () => patch()],
  [
    'change, the lists kept changing',
    503,
    () => vi.mocked(decideEdit).mockRejectedValue(new ListsChanged()),
    () => patch(),
  ],
  [
    'deletion, the lists kept changing',
    503,
    () => vi.mocked(deleteOwnProduct).mockRejectedValue(new ListsChanged()),
    () => remove(),
  ],
  [
    'name search failed',
    503,
    () => vi.mocked(decideEdit).mockRejectedValue(new ProductSearchError(new Error())),
    () => patch(),
  ],
  [
    'unknown outcome of a write',
    500,
    () => {
      decided({ status: 'write' });
      vi.mocked(saveEdit).mockRejectedValue(new UnknownOutcomeError(new Error()));
    },
    () => patch(),
  ],
  ['deletion', 200, () => vi.mocked(deleteOwnProduct).mockResolvedValue('deleted'), () => remove()],
  ['malformed id in a deletion', 404, () => {}, () => remove('../x')],
  [
    'deletion of no own product',
    404,
    () => {
      vi.mocked(deleteOwnProduct).mockResolvedValue('not-found');
      vi.mocked(accountExists).mockResolvedValue(true);
    },
    () => remove(),
  ],
  [
    'deletion, account gone',
    401,
    () => vi.mocked(deleteOwnProduct).mockResolvedValue('no-account'),
    () => remove(),
  ],
  [
    'deletion, rows are locked',
    503,
    () => vi.mocked(deleteOwnProduct).mockRejectedValue(busy()),
    () => remove(),
  ],
  [
    'deletion failed',
    500,
    () => vi.mocked(deleteOwnProduct).mockRejectedValue(new Error()),
    () => remove(),
  ],
];

describe('the answers of the own-product routes', () => {
  beforeEach(() => {
    signedIn();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it.each(cases)('%s: %i, private and not stored', async (_name, status, arrange, run) => {
    arrange();
    const response = await run();
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
});
