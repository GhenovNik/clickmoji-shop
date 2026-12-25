// @vitest-environment node
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { photoFile } from '@/test/photo-files';

// AGE-2111: the order of the checks and the answers, without a database. The table, the session and
// the races are in photo.integration.test.ts.
const doubles = vi.hoisted(() => ({
  requireUser: vi.fn(),
  checkRateLimit: vi.fn(),
  updateMany: vi.fn(),
  upsert: vi.fn(),
  findFirst: vi.fn(),
}));
vi.mock('@/lib/auth-guards', () => ({ requireUser: doubles.requireUser }));
vi.mock('@/lib/auth-security', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-security')>()),
  checkRateLimit: doubles.checkRateLimit,
}));
vi.mock('@/lib/prisma', () => {
  const prisma = {
    user: { updateMany: doubles.updateMany },
    userAvatarPhoto: { upsert: doubles.upsert, findFirst: doubles.findFirst },
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
  };
  return { prisma };
});

import { GET } from './[token]/route';
import { PUT } from './route';

const LIMIT = 1024 * 1024;
const signIn = (isGuest = false) =>
  doubles.requireUser.mockResolvedValue({ session: { user: { id: 'alice', isGuest } } });
const written = () => doubles.updateMany.mock.calls.length + doubles.upsert.mock.calls.length;

/** A body that arrives in parts; `read` says how much of it was taken. */
function parts(total: number, headers: Record<string, string> = {}) {
  const taken = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const size = Math.min(64 * 1024, total - taken.bytes);
        if (size === 0) return controller.close();
        taken.bytes += size;
        controller.enqueue(new Uint8Array(size).fill(0xff));
      },
    },
    { highWaterMark: 0 }
  );
  const init = { method: 'PUT', body, headers, duplex: 'half' } as RequestInit;
  return { taken, request: new Request('http://localhost/api/account/photo', init) };
}
const codeOf = async (response: Response) => ((await response.json()) as { code: string }).code;

beforeEach(() => {
  vi.resetAllMocks();
  signIn();
  doubles.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 1, resetAt: 0 });
  doubles.updateMany.mockResolvedValue({ count: 1 });
});

describe('PUT /api/account/photo', () => {
  it('reads nothing of the body for nobody, a guest or a caller above the limit', async () => {
    const refusals: [number, () => unknown][] = [
      [401, () => doubles.requireUser.mockResolvedValue(new Response(null, { status: 401 }))],
      [403, () => signIn(true)],
      [
        429,
        () => {
          signIn();
          doubles.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetAt: 0 });
        },
      ],
    ];
    for (const [status, arrange] of refusals) {
      arrange();
      const { taken, request } = parts(100);
      expect((await PUT(request)).status).toBe(status);
      expect(taken.bytes).toBe(0);
    }
    expect(doubles.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(doubles.checkRateLimit.mock.calls[0][0].key).toBe('account:photo:alice');
    expect(written()).toBe(0);
  });

  it.each([
    ['no declared length', {}],
    ['a false length', { 'content-length': '10' }],
    ['a length that is not a number', { 'content-length': 'x' }],
  ])('stops a body above 1 MB with %s', async (_title, headers) => {
    const { taken, request } = parts(20 * LIMIT, headers as Record<string, string>);
    const response = await PUT(request);
    expect(response.status).toBe(413);
    expect(await codeOf(response)).toBe('PHOTO_TOO_LARGE');
    // It did not wait for the rest.
    expect(taken.bytes).toBeLessThanOrEqual(LIMIT + 64 * 1024);
    expect(written()).toBe(0);
  });

  it('believes a declared length only when it is above the limit', async () => {
    const { taken, request } = parts(LIMIT + 1, { 'content-length': String(LIMIT + 1) });
    expect((await PUT(request)).status).toBe(413);
    expect(taken.bytes).toBe(0);
  });

  it('takes a body of exactly 1 MB and refuses one byte more', async () => {
    // The parts are not a picture, so the first one is refused for another reason.
    expect(await codeOf(await PUT(parts(LIMIT).request))).toBe('PHOTO_TYPE');
    expect(await codeOf(await PUT(parts(LIMIT + 1).request))).toBe('PHOTO_TOO_LARGE');
  });

  it('gives a failed write a code and no detail, in the answer and in the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    doubles.upsert.mockImplementation(async ({ create }) => {
      throw Object.assign(new Error(`Failing row contains (${create.token})`), { code: 'P2010' });
    });
    const response = await PUT(
      new Request('http://localhost/api/account/photo', {
        method: 'PUT',
        headers: { cookie: 'NEXT_LOCALE=es' },
        body: new Uint8Array(await photoFile({ width: 9, height: 9 })),
      })
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'No se pudo guardar la foto. Inténtalo de nuevo.',
      code: 'PHOTO_SAVE_FAILED',
    });
    const { token } = doubles.upsert.mock.calls[0][0].create;
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(inspect(log.mock.calls, { depth: 9 })).toContain('P2010');
    expect(inspect(log.mock.calls, { depth: 9 })).not.toContain(token);
    log.mockRestore();
  });
});

describe('GET /api/account/photo/[token]', () => {
  const get = () =>
    GET(new Request('http://localhost/api/account/photo/secret'), {
      params: Promise.resolve({ token: 'secret' }),
    });
  const headersOf = ({ headers }: Response) => [
    headers.get('cache-control'),
    headers.get('x-content-type-options'),
  ];
  const PRIVATE = ['private, no-store', 'nosniff'];

  it('asks for the token and the owner in one question', async () => {
    doubles.findFirst.mockResolvedValue({ bytes: new Uint8Array([1, 2]) });
    const response = await get();
    expect(response.status).toBe(200);
    expect(headersOf(response)).toEqual(PRIVATE);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
    expect(doubles.findFirst.mock.calls.map(([query]) => query.where)).toEqual([
      {
        token: 'secret',
        userId: 'alice',
        user: { isGuest: false, image: '/api/account/photo/secret' },
      },
    ]);
  });

  it('refuses without a session as it refuses an unknown token', async () => {
    doubles.findFirst.mockResolvedValue(null);
    const unknown = await get();
    doubles.requireUser.mockResolvedValue(Response.json({ error: 'no' }, { status: 401 }));
    const nobody = await get();
    for (const response of [unknown, nobody]) {
      expect(response.status).toBe(404);
      expect(headersOf(response)).toEqual(PRIVATE);
      expect(await response.text()).toBe('');
    }
    expect(doubles.findFirst).toHaveBeenCalledTimes(1);
  });

  it('does not take a failed read for a missing photo, and does not keep it either', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    doubles.findFirst.mockRejectedValue(new Error('no answer for secret'));
    const response = await get();
    expect(response.status).toBe(500);
    expect(headersOf(response)).toEqual(PRIVATE);
    expect(inspect(log.mock.calls)).not.toContain('secret');
    log.mockRestore();
  });
});
