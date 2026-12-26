// @vitest-environment node
import { execFile } from 'node:child_process';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { as, openFamilyDatabase, request, url } from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';

const limiter = vi.hoisted(() => ({ between: async (): Promise<void> => {} }));
vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) => ({
  ...(await original<object>()),
  checkRateLimit: async () => {
    await limiter.between();
    return { allowed: true, resetAt: 0 };
  },
}));

const NAME = 'Тайная антоновка';

// AC-8 of AGE-1980: the switch, and the command that a rollback waits for.
describe.skipIf(!url)('the switch of own variants', () => {
  const database = ownDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
  });
  beforeEach(async () => {
    await h.seedPeople();
    vi.stubEnv('OWN_VARIANTS_ENABLED', '1');
  });
  afterEach(() => {
    limiter.between = async () => {};
    vi.restoreAllMocks();
  });
  afterAll(() => database.remove({ 'the client': () => h?.db.$disconnect() }));

  async function own(method: 'POST' | 'PATCH' | 'DELETE', productId = 'apple') {
    const { POST } = await import('@/app/api/products/[productId]/variants/route');
    const one = await import('@/app/api/products/[productId]/variants/[variantId]/route');
    const body = method === 'DELETE' ? undefined : { name: NAME };
    const response = await as('anna', () =>
      method === 'POST'
        ? POST(request(method, body), { params: Promise.resolve({ productId }) })
        : one[method](request(method, body), {
            params: Promise.resolve({ productId, variantId: 'mine' }),
          })
    );
    return { status: response.status, body: await response.json() };
  }
  const insertOwn = () =>
    h.db.productVariant.create({
      data: {
        id: 'mine',
        productId: 'apple',
        name: 'Мой',
        nameEn: 'Мой',
        emoji: '',
        createdById: 'anna',
      },
    });
  const seen = async (): Promise<string[]> => {
    const { GET } = await import('@/app/api/products/route');
    const response = await as('anna', () => GET(request('GET')));
    const products: { id: string; variants: { id: string }[] }[] = await response.json();
    return products.find(({ id }) => id === 'apple')!.variants.map(({ id }) => id);
  };

  it.each([undefined, '', '0', 'true', 'on', '01', ' 1', '1 ', '１'])(
    'off as %j: a save is refused as for an unknown product before anything is read',
    async (value) => {
      const unknown = await own('POST', 'no-such-product');
      expect(unknown.status).toBe(404);
      await insertOwn();
      const before = await h.stateOf();
      vi.stubEnv('OWN_VARIANTS_ENABLED', value);
      const queries = vi.spyOn(pg.Client.prototype, 'query');
      expect(await own('POST')).toEqual(unknown);
      expect(await own('PATCH')).toEqual(unknown);
      expect(queries).not.toHaveBeenCalled();
      expect(await h.stateOf()).toEqual(before);

      // What is there can still be read, and removed by its owner.
      expect(await seen()).toEqual(['gala', 'mine']);
      expect((await own('DELETE')).status).toBe(200);
      expect(await seen()).toEqual(['gala']);
      expect(queries).toHaveBeenCalled();
    }
  );

  it('on as "1": a save works', async () => {
    expect((await own('POST')).status).toBe(200);
    expect(await seen()).toHaveLength(2);
  });

  describe('npm run check:own-variants', () => {
    const check = (args: string[], databaseUrl = process.env.DATABASE_URL) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const { DATABASE_URL: _, ...env } = process.env;
        execFile(
          'npm',
          ['run', '--silent', 'check:own-variants', '--', ...args],
          { env: databaseUrl === '' ? env : { ...env, DATABASE_URL: databaseUrl } },
          (error, stdout, stderr) =>
            resolve({ code: error ? Number(error.code) : 0, stdout, stderr })
        );
      });
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

    it('refuses without a real time of the drain', { timeout: 60_000 }, async () => {
      const wrong = [
        [],
        ['--drained-at'],
        ['--drained-at', ''],
        ['--drained-at', 'yes'],
        ['--drained-at', '2026-12-01'],
        ['--drained-at', '2026-12-01T10:00:00'],
        ['--drained-at', '2026-02-30T10:00:00Z'],
        ['--drained-at', '2026-12-01T25:00:00Z'],
        ['--drained-at', '2026-12-01T10:00:00Z', '--force'],
        ['2026-12-01T10:00:00Z'],
      ];
      // Four at a time: each one is a process of its own.
      for (let from = 0; from < wrong.length; from += 4) {
        const answers = await Promise.all(wrong.slice(from, from + 4).map((args) => check(args)));
        for (const answer of answers) {
          expect(answer).toMatchObject({ code: 1, stdout: '' });
          expect(answer.stderr).toContain('Usage:');
        }
      }
    });

    it('is an error without a database and never prints its address', async () => {
      const [missing, dead] = await Promise.all([
        check(['--drained-at', minutesAgo(5)], ''),
        check(
          ['--drained-at', minutesAgo(5)],
          'postgresql://someone:hidden@127.0.0.1:1/nothing_test'
        ),
      ]);
      expect(missing).toMatchObject({ code: 1, stdout: '' });
      expect(missing.stderr).toContain('MISSING_DATABASE_URL');
      expect(dead).toMatchObject({ code: 1, stdout: '' });
      expect(dead.stderr).toMatch(/^check-own-variants failed: [A-Z0-9_]+\n$/);
    });

    it(
      'counts a save that was accepted before the switch went off',
      { timeout: 60_000 },
      async () => {
        const accepted = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        limiter.between = async () => {
          accepted.resolve();
          await release.promise;
        };
        const saving = own('POST');
        await accepted.promise;
        vi.stubEnv('OWN_VARIANTS_ENABLED', '0');

        // The drain is not over, and the empty table of now would have said "none".
        const early = await check(['--drained-at', minutesAgo(-10)]);
        expect(early).toMatchObject({ code: 1, stdout: '' });
        expect(early.stderr).toContain('the drain is not over yet');

        release.resolve();
        expect((await saving).status).toBe(200);
        const before = await h.stateOf();
        const after = await check(['--drained-at', minutesAgo(1)]);
        expect(after.code).toBe(1);
        expect(after.stdout).toMatch(/^Own variants: 1\n/);
        expect(after.stdout).toContain('does not prove steps 1 and 2');
        expect(after.stdout + after.stderr).not.toMatch(/антоновка|anna|postgres/i);

        await h.db.productVariant.deleteMany({ where: { createdById: { not: null } } });
        const empty = await check(['--drained-at', minutesAgo(1)]);
        expect(empty.code).toBe(0);
        expect(empty.stdout).toMatch(/^Own variants: 0\n/);
        expect((await h.stateOf()).users).toEqual(before.users);
      }
    );
  });
});
