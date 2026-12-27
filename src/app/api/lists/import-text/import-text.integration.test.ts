// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import {
  IMPORT_REQUEST_TTL_MS,
  newImportRequestId,
  type ImportIssue,
  type ImportLineChoice,
} from '@/lib/import-request';
import type { PrismaHooks } from '@/test/hooked-prisma';

// "Import list from text" end to end on a real PostgreSQL. Only the AI provider (the @google/genai
// SDK) and Redis are faked; the route handler, search, limits, AI budget, prompt, response parsing
// and the writes run for real. An "instance" is a second copy of every module with a database client
// of its own: it shares nothing in memory with the first one, like another or a restarted server.
// Opt-in like the other *.integration.test.ts files: set INTEGRATION_DATABASE_URL to a disposable,
// migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;

const provider = vi.hoisted(() => ({
  prompts: [] as string[],
  reply: (async () => '[]') as () => Promise<string>,
  userId: '',
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        provider.prompts.push(contents);
        return { text: await provider.reply() };
      },
    };
  },
}));

// A product that is deleted between the search and every one of the three writes of a step cannot be
// staged with real deletions: while the switch is on, the check inside the write sees nothing.
const vanished = vi.hoisted(() => ({ on: false, asked: 0 }));
vi.mock('@/lib/services/own-link-visibility', async (original) => {
  const actual = await original<typeof import('@/lib/services/own-link-visibility')>();
  const lockVisibleCards: typeof actual.lockVisibleCards = async (...args) => {
    if (!vanished.on) return actual.lockVisibleCards(...args);
    vanished.asked += 1;
    return { products: new Set(), variants: new Map() };
  };
  return { lockVisibleCards };
});

vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: provider.userId, role: 'USER' } } }),
}));

vi.mock('@/lib/prisma', async () => {
  const { createHookedPrisma } = await import('@/test/hooked-prisma');
  return createHookedPrisma(process.env.INTEGRATION_DATABASE_URL);
});

type Instance = {
  POST: (typeof import('./route'))['POST'];
  checkRateLimit: (typeof import('@/lib/auth-security'))['checkRateLimit'];
  hooks: PrismaHooks;
};
type Body = {
  text: string;
  requestId?: string;
  listId?: string;
  choices?: ImportLineChoice[];
};

function barrier() {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
}

// The only use of Redis by an import is the hourly limit: INCR, PTTL, PEXPIRE in one pipeline.
const hourlyCounts = new Map<string, number>();
const workingRedis = vi.fn(async (_url: string, init: { body: string }) => {
  const [[, key]] = JSON.parse(init.body) as string[][];
  hourlyCounts.set(key, (hourlyCounts.get(key) ?? 0) + 1);
  return Response.json([{ result: hourlyCounts.get(key) }, { result: 60_000 }, { result: 1 }]);
});

describe.skipIf(!url)('POST /api/lists/import-text on PostgreSQL', () => {
  const tag = Math.random()
    .toString(36)
    .replace(/[^a-z]/g, '')
    .slice(0, 6);
  const milk = `Молоко${tag}`;
  const eggs = `Яйца${tag}`;
  const soda = `Тархун${tag}`;
  const proposal = {
    line: 1,
    nameRu: soda,
    nameEn: `Tarragon${tag}`,
    categoryName: `Dairy ${tag}`,
  };

  let db: PrismaClient;
  let first: Instance;
  let listId: string;
  let categoryId: string;
  let stranger: string;
  const clients: PrismaClient[] = [];

  async function startInstance(): Promise<Instance> {
    vi.resetModules();
    const { POST } = await import('./route');
    const { checkRateLimit } = await import('@/lib/auth-security');
    const { prisma, hooks } = (await import('@/lib/prisma')) as unknown as {
      prisma: PrismaClient;
      hooks: PrismaHooks;
    };
    clients.push(prisma);
    return { POST, checkRateLimit, hooks };
  }

  async function send(body: Body, { POST } = first) {
    const response = await POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ listId, requestId: newImportRequestId(), ...body }),
      })
    );
    const json = await response.json();
    const unresolved: ImportIssue[] = json.results?.unresolved ?? [];
    return { status: response.status, body: json, unresolved };
  }
  const reply = (entries: unknown[]) => {
    provider.reply = async () => JSON.stringify(entries);
  };
  const loseParse = () => {
    provider.reply = async () => {
      throw new Error('socket closed');
    };
  };
  const items = async (list = listId) =>
    (
      await db.item.findMany({
        where: { listId: list },
        include: { product: true, variant: true },
        orderBy: { createdAt: 'asc' },
      })
    ).map((item) => [item.variant?.name ?? item.product.name, item.note]);
  const removeItems = () => db.item.deleteMany({ where: { listId } });
  const ownProducts = () => db.product.findMany({ where: { createdById: provider.userId } });
  const steps = () => db.importRequest.findMany({ where: { userId: provider.userId } });
  const waitingForLock = () =>
    vi.waitFor(async () => {
      const waiting = await db.$queryRaw`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%import_requests%'`;
      expect(waiting).toHaveLength(1);
    });
  const mixed = (): Body & { requestId: string } => ({
    requestId: newImportRequestId(),
    text: `${milk} 2 л\n${soda}`,
  });
  const milkRow = [[milk, '2 л']];
  const confirm = (issue: ImportIssue): ImportLineChoice => ({
    line: 0,
    draft: issue.draft,
    note: issue.addition,
    confirmation: {
      name: issue.name,
      rejected: [...issue.rejected, ...issue.cards.map((c) => c.matchedVariant?.id ?? c.id)],
      draft: issue.draft,
    },
  });
  /** A step that adds an existing card and creates a product. */
  const writing = (): Body & { requestId: string } => {
    const draft = { nameRu: soda, nameEn: `Tarragon${tag}`, categoryId };
    return {
      requestId: newImportRequestId(),
      text: `${milk}\n${soda}`,
      choices: [{ line: 1, draft, confirmation: { name: soda, rejected: [], draft } }],
    };
  };

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    vi.stubEnv('INTEGRATION_DATABASE_URL', await createDatabase(url));
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
    // The monthly budget is one for the whole database: earlier runs must not exhaust it.
    vi.stubEnv('AI_MONTHLY_BUDGET_USD', '1000000');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    first = await startInstance();
    [db] = clients;
    stranger = (await db.user.create({ data: { email: `stranger-${tag}@example.test` } })).id;
    const order = 2_000_000 + Math.floor(Math.random() * 1_000_000);
    categoryId = (
      await db.category.create({
        data: { name: `Молочное ${tag}`, nameEn: `Dairy ${tag}`, emoji: '🧺', order },
      })
    ).id;
    const base = { emoji: '🥛', categoryId };
    await db.product.create({ data: { ...base, name: milk, nameEn: `Milk${tag}` } });
    await db.product.create({
      data: {
        ...base,
        name: eggs,
        nameEn: `Eggs${tag}`,
        variants: { create: { name: `Перепелиные${tag}`, nameEn: `Quail${tag}`, emoji: '🥚' } },
      },
    });
    await db.product.create({
      data: {
        ...base,
        name: `Чужое${tag}`,
        nameEn: `Foreign${tag}`,
        isGlobal: false,
        createdById: stranger,
      },
    });
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await Promise.all(clients.map((client) => client.$disconnect()));
  });

  // A user for every test, so the hourly and the daily limits start anew.
  beforeEach(async ({ onTestFinished }) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    provider.prompts = [];
    reply([proposal]);
    const email = `import-${randomBytes(6).toString('hex')}-${tag}@example.test`;
    const { id } = await db.user.create({ data: { email } });
    provider.userId = id;
    onTestFinished(async () => {
      await db.product.deleteMany({ where: { createdById: id } });
    });
    listId = (await db.list.create({ data: { userId: provider.userId, name: 'Покупки' } })).id;
  });
  afterEach(() => {
    vanished.on = false;
    vi.useRealTimers();
  });

  it('adds existing cards, a variant included, with their notes and without an AI call', async () => {
    const result = await send({
      text: `${milk} 2 л\nперепелиные${tag} яйца${tag}\n${eggs}; ${milk}`,
    });
    expect(result.status).toBe(200);
    expect(await items()).toEqual([
      [milk, '2 л'],
      [`Перепелиные${tag}`, null],
      [eggs, null],
      [milk, null],
    ]);
    expect(result.unresolved).toEqual([]);
    expect(provider.prompts).toEqual([]);
    expect(await db.aiUsageCounter.count({ where: { userId: provider.userId } })).toBe(0);
  });

  it('creates a product only after the draft is confirmed', async () => {
    reply([{ ...proposal, note: '2 бутылки' }]);
    const text = `${soda} 2 бутылки`;
    const parsed = await send({ text: `${milk}\n${text}` });
    expect(await items()).toEqual([[milk, null]]);
    expect(await ownProducts()).toEqual([]);
    expect(parsed.unresolved).toMatchObject([{ kind: 'new', text }]);

    const request = {
      requestId: newImportRequestId(),
      text,
      choices: [confirm(parsed.unresolved[0])],
    };
    const created = await send(request);
    expect(created.body.results.created).toHaveLength(1);
    expect((await send(request)).body).toEqual(created.body);
    expect(await ownProducts()).toMatchObject([
      { name: soda, emoji: '', isGlobal: false, emojiPending: true },
    ]);
    expect(await items()).toHaveLength(2);
    expect(provider.prompts).toHaveLength(1);
  });

  it('never shows or takes a private product of another user', async () => {
    const foreign = await db.product.findFirstOrThrow({ where: { createdById: stranger } });
    reply([{ ...proposal, existingProductId: foreign.id }]);
    const pick = { productId: foreign.id, variantId: null };
    const result = await send({ text: `Чужое${tag}`, choices: [{ line: 0, pick }] });
    expect(JSON.stringify(result.body)).not.toContain(foreign.id);
    expect(provider.prompts[0]).not.toContain(foreign.id);
    expect(await items()).toEqual([]);

    const list = await db.list.create({ data: { userId: stranger, name: 'Чужой' } });
    expect((await send({ text: milk, listId: list.id })).status).toBe(404);
    expect(await db.item.count({ where: { listId: list.id } })).toBe(0);
  });

  // AGE-2090, FR-15: a product that is gone is never a 500, and a repeat calls nobody again.
  // It stands before the cases that stub a budget or a role: one that fails leaves its stub behind.
  describe('a product that vanishes under every write of a step', () => {
    beforeEach(() => {
      vanished.on = true;
      vanished.asked = 0;
    });
    // Only the write before the AI call adds rows; what the AI proposes waits for a press.
    it('answers 503, keeps nothing and calls no AI; a repeat then calls it once', async () => {
      // The second line is like no card of this file, so it goes to the AI.
      const request = { requestId: newImportRequestId(), text: `${milk} 2 л\nЩыхфюжэ` };
      const refused = await send(request);
      expect([refused.status, refused.body.code]).toEqual([503, 'IMPORT_SEARCH_FAILED']);
      expect(vanished.asked).toBe(3);
      expect(await items()).toEqual([]);
      expect(await steps()).toEqual([]);
      expect(provider.prompts).toEqual([]);
      expect(await db.aiUsageCounter.count({ where: { userId: provider.userId } })).toBe(0);

      vanished.on = false;
      expect((await send(request)).status).toBe(200);
      expect(await items()).toEqual(milkRow);
      expect(provider.prompts).toHaveLength(1);
    });
  });

  const noRedis = { address: '', answer: undefined };
  const setups = [
    { name: 'one instance without Redis', instances: 1, ...noRedis },
    { name: 'two instances without Redis', instances: 2, ...noRedis },
    {
      name: 'two instances, Redis does not answer',
      instances: 2,
      address: 'https://redis.invalid',
      answer: vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    },
    {
      name: 'two instances and a working Redis',
      instances: 2,
      address: 'https://redis.invalid',
      answer: workingRedis,
    },
  ];
  describe.each(setups)('FR-10: $name', ({ instances, address, answer }) => {
    let a: Instance;
    let b: Instance;
    beforeAll(async () => {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', address);
      vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
      if (answer) vi.stubGlobal('fetch', answer);
      a = await startInstance();
      b = instances === 1 ? a : await startInstance();
      vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    });
    afterAll(() => vi.unstubAllGlobals());
    const work = async () => undefined;
    beforeEach(() => {
      a.hooks.before = work;
      b.hooks.before = work;
    });
    /** Holds an instance before its first query that matches; `reached` tells that it waits. */
    const hold = ({ hooks }: Instance, matches: (query: string) => boolean) => {
      const reached = barrier();
      const released = barrier();
      hooks.before = async (query) => {
        if (!matches(query)) return;
        hooks.before = work;
        reached.open();
        await released.passed;
      };
      return { reached: reached.passed, release: released.open };
    };
    const breakBefore = ({ hooks }: Instance, name: string) => {
      hooks.before = async (query) => {
        if (query === name) throw new Error('database error');
      };
    };
    /** Breaks the n-th saving after the provider: the claim, the parse, the answer. */
    const breakSaving = ({ hooks }: Instance, from: number) => {
      let saving = 0;
      hooks.before = async (query) => {
        if (query === 'ImportRequest.updateMany' && (saving += 1) >= from) {
          throw new Error('database error');
        }
      };
    };

    it('AC-15: several repeats, also after a restart, do not bring back a removed row', async () => {
      const request = mixed();
      const answer = await send(request, a);
      expect(answer.unresolved).toMatchObject([{ kind: 'new' }]);
      expect(await items()).toEqual(milkRow);
      await removeItems();
      const restarted = await startInstance();
      for (const instance of [b, a, restarted, b]) {
        expect((await send(request, instance)).body).toEqual(answer.body);
      }
      expect(await items()).toEqual([]);
      expect(provider.prompts).toHaveLength(1);

      // A new import may add the same row.
      await send({ text: `${milk} 2 л` }, b);
      expect(await items()).toEqual(milkRow);
    });

    it('AC-15: a copy that has finished its search before the write and the removal', async () => {
      const request = mixed();
      const late = hold(
        b,
        (query) => query === 'ImportRequest.createMany' || query.includes('FOR UPDATE')
      );
      const second = send(request, b);
      await late.reached;
      const answer = await send(request, a);
      await removeItems();
      late.release();
      expect((await second).body).toEqual(answer.body);
      expect(await items()).toEqual([]);
      expect(provider.prompts).toHaveLength(1);
    });

    it('AC-15: deleting the product or the list does not delete the mark', async () => {
      const request = writing();
      const answer = await send(request, a);
      expect(answer.body.results.created).toHaveLength(1);
      await db.product.deleteMany({ where: { createdById: provider.userId } });
      await removeItems();
      expect((await send(request, b)).body).toEqual(answer.body);
      expect([await items(), await ownProducts()]).toEqual([[], []]);
      await db.list.delete({ where: { id: listId } });
      expect((await send(request, b)).body).toEqual(answer.body);
      expect(await steps()).toHaveLength(1);
    });

    it('admission: an expired step is refused with its row and without it', async () => {
      const now = Date.now();
      // The steps are made in the past: a clock ahead would delete the live rows of other tests.
      const stepOfAge = async (age: number) => {
        vi.useFakeTimers({ toFake: ['Date'], now: now - age });
        const request = { requestId: newImportRequestId(), text: milk };
        expect((await send(request, a)).status).toBe(200);
        vi.useRealTimers();
        return request;
      };
      const stored = async ({ requestId }: { requestId: string }) =>
        (await steps()).some((row) => row.requestId === requestId);
      const old = await stepOfAge(IMPORT_REQUEST_TTL_MS + 1_000);
      const purged = await stepOfAge(2 * IMPORT_REQUEST_TTL_MS + 1_000);
      expect((await send(old, b)).body.code).toBe('IMPORT_EXPIRED');
      expect((await send(purged, b)).body.code).toBe('IMPORT_EXPIRED');
      expect((await send({ text: eggs }, b)).status).toBe(200);
      expect([await stored(old), await stored(purged)]).toEqual([true, false]);
      expect((await send(purged, b)).body.code).toBe('IMPORT_EXPIRED');
      expect(await items()).toHaveLength(3);
      expect(provider.prompts).toEqual([]);
    });

    it('admission: another content under the same id is refused, also at the same time', async () => {
      const request = writing();
      const answer = await send(request, a);
      const [choice] = request.choices!;
      const { draft, confirmation } = choice;
      const other = await db.list.create({ data: { userId: provider.userId, name: 'Дача' } });
      const changes: Array<[Partial<Body>] | [Partial<ImportLineChoice>, 'choice']> = [
        [{ listId: other.id }],
        [{ text: `${eggs}\n${soda}` }],
        [{ single: true }, 'choice'],
        [{ note: '1 шт' }, 'choice'],
        [{ pick: { productId: 'another', variantId: null } }, 'choice'],
        [{ confirmation: { ...confirmation!, name: 'another' } }, 'choice'],
        [{ confirmation: { ...confirmation!, rejected: ['another'] } }, 'choice'],
        [{ draft: { ...draft!, nameRu: 'Другое' } }, 'choice'],
        [{ draft: { ...draft!, nameEn: 'Another' } }, 'choice'],
        [{ draft: { ...draft!, categoryId: 'another' } }, 'choice'],
      ];
      for (const [change, part] of changes) {
        const changed = (body: Body): Body =>
          part ? { ...body, choices: [{ ...choice, ...change }] } : { ...body, ...change };
        expect((await send(changed(request), b)).body.code).toBe('IMPORT_REUSED');
        expect((await send(request, b)).body).toEqual(answer.body);

        // Both have finished their search when one of them writes; the product exists by now.
        const race = { ...request, requestId: newImportRequestId() };
        const own = { list: { userId: provider.userId } };
        const before = (await db.item.findMany({ where: own })).map(({ id }) => id);
        const held = hold(a, (query) => query === 'ImportRequest.createMany');
        const one = send(race, a);
        await held.reached;
        const two = send(changed(race), b);
        held.release();
        const results = await Promise.all([one, two]);
        expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
        const { added } = results.find(({ status }) => status === 200)!.body.results;
        expect(await db.item.count({ where: own })).toBe(before.length + added.length);
      }
      expect(await ownProducts()).toHaveLength(1);
      expect(provider.prompts).toEqual([]);
    });

    it('search: after a database error the step starts anew', async () => {
      const request = mixed();
      a.hooks.before = async (query) => {
        if (query.includes('products')) throw new Error('database error');
      };
      const failed = await send(request, a);
      expect([failed.status, failed.body.code]).toEqual([503, 'IMPORT_SEARCH_FAILED']);
      expect([await items(), await steps(), provider.prompts]).toEqual([[], [], []]);
      a.hooks.before = work;
      expect((await send(request, b)).unresolved).toMatchObject([{ kind: 'new' }]);
      expect(await items()).toEqual(milkRow);
      expect(provider.prompts).toHaveLength(1);
    });

    it('write: a failure leaves nothing behind, and the waiting copy writes instead', async () => {
      const request = writing();
      breakBefore(a, 'Item.create');
      const failed = await send(request, a);
      expect(failed.status).toBe(500);
      expect([await items(), await ownProducts(), await steps()]).toEqual([[], [], []]);

      if (a !== b) {
        // The first copy fails while the second one waits for its transaction.
        const held = hold(a, (query) => query === 'ImportRequest.update');
        const one = send(request, a);
        await held.reached;
        const two = send(request, b);
        await waitingForLock();
        breakBefore(a, 'ImportRequest.update');
        held.release();
        expect((await two).body.results.created).toHaveLength(1);
        await one;
      }
      a.hooks.before = work;
      const copies = await Promise.all([a, b, a, b].map((instance) => send(request, instance)));
      for (const { body } of copies) {
        expect(body.results).toMatchObject({ added: [{}, {}], created: [{}] });
      }
      expect(await items()).toHaveLength(2);
      expect(await ownProducts()).toHaveLength(1);
      const user = await db.user.findUniqueOrThrow({ where: { id: provider.userId } });
      expect(user.createdProductsCount).toBe(1);
      expect(provider.prompts).toEqual([]);
    });

    it('write done, then a break before the AI call: one call and no write', async () => {
      const request = mixed();
      const stopped = hold(a, (query) => query === 'ImportRequest.updateMany');
      const one = send(request, a);
      await stopped.reached;
      expect(provider.prompts).toEqual([]);
      await removeItems();
      const repeat = await send(request, b);
      expect(repeat.body.results.added).toMatchObject([{ note: '2 л' }]);
      expect(repeat.unresolved).toMatchObject([{ text: soda, kind: 'new' }]);
      expect((await send(request, b)).body).toEqual(repeat.body);
      // The first copy was only late: it does not pay again and shows the result of the other one.
      stopped.release();
      expect((await one).unresolved).toMatchObject([{ text: soda, kind: 'new' }]);
      expect(await items()).toEqual([]);
      expect(provider.prompts).toHaveLength(1);
    });

    it.each(['the hourly limit', 'the daily quota', 'the monthly budget'])(
      'before the provider: refused by %s, then one call without a write',
      async (refusal) => {
        const now = Date.now();
        const hourly = refusal === 'the hourly limit';
        if (hourly) {
          for (const { checkRateLimit } of new Set([a, b])) {
            const key = `ai:import:${provider.userId}`;
            for (let n = 0; n < 10; n += 1) {
              await checkRateLimit({ key, limit: 10, windowMs: 60 * 60 * 1000 });
            }
          }
        }
        if (refusal === 'the daily quota') vi.stubEnv('AI_DAILY_CALLS_PER_USER', '0');
        if (refusal === 'the monthly budget') vi.stubEnv('AI_MONTHLY_BUDGET_USD', 'broken');
        const request = mixed();
        const answers = [await send(request, a), await send(request, b)];
        await removeItems();
        for (const { status, body, unresolved } of answers) {
          expect([status, body.results.added.length]).toEqual([200, 1]);
          expect(unresolved).toMatchObject([{ text: soda, kind: 'unavailable' }]);
        }
        expect(provider.prompts).toEqual([]);

        vi.stubEnv('AI_DAILY_CALLS_PER_USER', undefined);
        vi.stubEnv('AI_MONTHLY_BUDGET_USD', '1000000');
        if (hourly) {
          vi.useFakeTimers({ toFake: ['Date'], now: now + 61 * 60 * 1000 });
          hourlyCounts.clear();
        }
        const lifted = await send(request, b);
        expect(lifted.unresolved).toMatchObject([{ text: soda, kind: 'new' }]);
        expect((await send(request, a)).body).toEqual(lifted.body);
        expect(provider.prompts).toHaveLength(1);
        expect(await items()).toEqual([]);
      }
    );

    describe('one unit of the hourly limit for a step', () => {
      const options = () => ({
        key: `ai:import:${provider.userId}`,
        limit: 10,
        windowMs: 60 * 60 * 1000,
      });
      const shared = instances === 1 || answer === workingRedis;
      const limiters = shared ? [() => a] : [() => a, () => b];
      const use = async (units: number) => {
        for (const limiter of limiters) {
          for (let n = 0; n < units; n += 1) await limiter().checkRateLimit(options());
        }
      };
      /** Takes what is left and so tells how much the steps have used. */
      const used = async () => {
        let left = 0;
        for (const limiter of limiters) {
          while ((await limiter().checkRateLimit(options())).allowed) left += 1;
        }
        return limiters.length * 10 - left;
      };
      /** Two copies that have both passed everything before the budget of the day. */
      const race = async (request: Body) => {
        let arrived = 0;
        const both = barrier();
        for (const { hooks } of [a, b]) {
          hooks.before = async (query) => {
            if (!query.includes('INSERT INTO ai_usage_counters')) return;
            if ((arrived += 1) === 2) both.open();
            // One copy may have been refused before it comes here.
            await Promise.race([both.passed, new Promise((resolve) => setTimeout(resolve, 500))]);
          };
        }
        const copies = await Promise.all([send(request, a), send(request, b)]);
        for (const { hooks } of [a, b]) hooks.before = work;
        return copies;
      };

      it('two copies and repeats', async () => {
        const request = mixed();
        await race(request);
        for (const instance of [a, b]) {
          expect((await send(request, instance)).unresolved).toMatchObject([{ kind: 'new' }]);
        }
        expect(provider.prompts).toHaveLength(1);
        expect(await used()).toBe(1);
      });

      it('copies at the limit leave the last unit to another import', async () => {
        await use(8);
        await race(mixed());
        expect((await send({ text: soda }, a)).unresolved).toMatchObject([{ kind: 'new' }]);
        if (shared) expect((await send({ text: soda }, b)).status).toBe(429);
        expect(provider.prompts).toHaveLength(2);
      });

      it('a copy of the step that takes the last unit is not refused', async () => {
        await use(9);
        const request = mixed();
        const kinds = (await race(request)).map(({ unresolved }) => unresolved[0].kind);
        expect(kinds).toContain('new');
        expect(kinds).not.toContain('unavailable');
        expect((await send(request, b)).unresolved).toMatchObject([{ kind: 'new' }]);
        expect(provider.prompts).toHaveLength(1);
      });

      it.each([
        ['the daily quota', 'AI_DAILY_CALLS_PER_USER', '0', undefined],
        ['the monthly budget', 'AI_MONTHLY_BUDGET_USD', 'broken', '1000000'],
      ])('refusals by %s, then one call', async (_name, env, refusing, normal) => {
        const request = mixed();
        vi.stubEnv(env, refusing);
        for (const instance of [a, b, a]) {
          expect((await send(request, instance)).unresolved).toMatchObject([
            { kind: 'unavailable' },
          ]);
        }
        vi.stubEnv(env, normal);
        expect((await send(request, b)).unresolved).toMatchObject([{ kind: 'new' }]);
        expect(provider.prompts).toHaveLength(1);
        expect(await used()).toBe(1);
      });
    });

    it('provider: a break after sending stays unknown until a new step', async () => {
      loseParse();
      const request = mixed();
      for (const instance of [a, b, a]) {
        const { body, unresolved } = await send(request, instance);
        expect(body.results.added).toHaveLength(1);
        expect(unresolved).toMatchObject([{ text: soda, kind: 'unknown' }]);
      }
      expect(provider.prompts).toHaveLength(1);
      reply([proposal]);
      expect((await send({ text: soda }, b)).unresolved).toMatchObject([{ kind: 'new' }]);
      expect(provider.prompts).toHaveLength(2);
      expect(await items()).toEqual(milkRow);
    });

    it('after the provider: the saved result is shown when the answer was not saved', async () => {
      const request = mixed();
      breakSaving(a, 3);
      const answer = await send(request, a);
      const [row] = await steps();
      expect([row.parse !== null, row.response]).toEqual([true, null]);
      await removeItems();
      expect((await send(request, b)).body).toEqual(answer.body);
      expect((await send(request, b)).body).toEqual(answer.body);
      expect(await items()).toEqual([]);
      expect(provider.prompts).toHaveLength(1);
    });

    it('after the provider: a result that was not saved is shown once, then unknown', async () => {
      const request = mixed();
      breakSaving(a, 2);
      expect((await send(request, a)).unresolved).toMatchObject([{ kind: 'new' }]);
      a.hooks.before = work;
      for (const instance of [b, a]) {
        expect((await send(request, instance)).unresolved).toMatchObject([{ kind: 'unknown' }]);
      }
      expect(await items()).toEqual(milkRow);
      expect(provider.prompts).toHaveLength(1);
    });

    it('parse in progress: copies do not call again and hold no transaction open', async () => {
      const called = barrier();
      const answered = barrier();
      provider.reply = async () => {
        called.open();
        await answered.passed;
        return JSON.stringify([proposal]);
      };
      const request = mixed();
      const one = send(request, a);
      await called.passed;
      // No transaction keeps the list or the step while the provider works.
      const free = await db.$queryRaw`
        SELECT 1 FROM lists l, import_requests r
        WHERE l.id = ${listId} AND r."requestId" = ${request.requestId} FOR UPDATE NOWAIT`;
      expect(free).toHaveLength(1);
      for (const { unresolved } of await Promise.all([send(request, b), send(request, b)])) {
        expect(unresolved).toMatchObject([{ kind: 'unknown' }]);
      }
      answered.open();
      const { body, unresolved } = await one;
      expect(unresolved).toMatchObject([{ kind: 'new' }]);
      expect((await send(request, b)).body).toEqual(body);
      expect(await items()).toEqual(milkRow);
      expect(provider.prompts).toHaveLength(1);
    });

    it('copies that start together write once and call once', async () => {
      const request = mixed();
      const copies = await Promise.all([a, b, a, b, b].map((instance) => send(request, instance)));
      for (const { status, body, unresolved } of copies) {
        expect([status, body.results.added.length]).toEqual([200, 1]);
        expect(['new', 'unknown']).toContain(unresolved[0].kind);
      }
      expect(copies.some(({ unresolved }) => unresolved[0].kind === 'new')).toBe(true);
      expect(await items()).toEqual(milkRow);
      expect(provider.prompts).toHaveLength(1);
      // Only the call that was made is charged.
      const charged = await db.aiUsageCounter.aggregate({
        where: { userId: provider.userId },
        _sum: { count: true },
      });
      expect(charged._sum.count).toBe(1);
    });
  });

  it('a Redis that hangs inside the claim: one call, one unit, no lost copy', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
    vi.stubGlobal(
      'fetch',
      (_url: string, { signal }: RequestInit) =>
        new Promise((_resolve, reject) =>
          signal!.addEventListener('abort', () => reject(signal!.reason))
        )
    );
    try {
      const [a, b] = [await startInstance(), await startInstance()];
      const request = mixed();
      const copies = await Promise.all([a, b, a, b].map((instance) => send(request, instance)));
      for (const { status, unresolved } of copies) {
        expect(status).toBe(200);
        expect(['new', 'unknown']).toContain(unresolved[0].kind);
      }
      expect((await send(request, b)).unresolved).toMatchObject([{ kind: 'new' }]);
      expect(provider.prompts).toHaveLength(1);
      expect(await items()).toEqual(milkRow);
    } finally {
      vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
      vi.unstubAllGlobals();
    }
  });

  describe('the table', () => {
    const fill = (count: number, response: string | null, expiresAt: Date, userId: string) =>
      db.$executeRaw`
        INSERT INTO import_requests ("userId", "requestId", fingerprint, response, "expiresAt")
        SELECT ${userId}, ${`${expiresAt.getTime()}-`} || n, 'x', ${response}::json, ${expiresAt}
        FROM generate_series(1, ${count}::int) n`;
    const later = () => new Date(Date.now() + 60_000);

    it.each([
      ['1000 steps', 999, () => null],
      // Random text cannot be packed, so this is also its stored size.
      ['16 MB', 4, () => JSON.stringify(randomBytes(3 * 1024 * 1024 + 4096).toString('base64'))],
    ])('limit of %s: a new step is refused, a repeat is not', async (_name, count, answer) => {
      const known = { requestId: newImportRequestId(), text: milk };
      const accepted = await send(known);
      await fill(count, answer(), later(), provider.userId);
      const refused = await send({ text: `${eggs}\n${soda}` });
      expect(refused.status).toBe(429);
      expect((await send(known)).body).toEqual(accepted.body);
      expect(await items()).toEqual([[milk, null]]);
      expect(provider.prompts).toEqual([]);
      await db.importRequest.updateMany({
        where: { userId: provider.userId },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      expect((await send({ text: eggs })).status).toBe(200);
    });

    it('the limit reads the sizes, not the stored values', async () => {
      const large = JSON.stringify(randomBytes(3 * 1024 * 1024).toString('base64'));
      await fill(4, large, later(), provider.userId);
      const plan = JSON.stringify(
        await db.$queryRaw`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT COUNT(*), SUM(pg_column_size(response)) FROM import_requests
          WHERE "userId" = ${provider.userId}`
      );
      const [, hit] = plan.match(/"Shared Hit Blocks":(\d+)/)!;
      const [, read] = plan.match(/"Shared Read Blocks":(\d+)/)!;
      // 16 MB are 2000 pages of 8 KB.
      expect(Number(hit) + Number(read)).toBeLessThan(50);
    });

    it('cleanup takes a small batch and waits for nobody', async () => {
      await db.importRequest.deleteMany({ where: { expiresAt: { lt: new Date() } } });
      await fill(150, null, new Date(0), stranger);
      await fill(3, null, later(), stranger);
      const expired = () =>
        db.importRequest.count({ where: { userId: stranger, expiresAt: { lt: new Date() } } });
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT 1 FROM import_requests WHERE "requestId" = '0-1' FOR UPDATE`;
        expect((await send({ text: milk })).status).toBe(200);
        expect(await expired()).toBe(50);
        expect((await send({ text: milk })).status).toBe(200);
        expect(await expired()).toBe(1);
      });
      expect((await send({ text: milk })).status).toBe(200);
      expect(await expired()).toBe(0);
      expect(await db.importRequest.count({ where: { userId: stranger } })).toBe(3);
    });

    it('AC-16: deleting an account deletes its marks and no others', async () => {
      await db.importRequest.deleteMany({ where: { userId: stranger } });
      await fill(2, null, later(), stranger);
      const hash = (await import('bcryptjs')).default.hashSync('Password123', 4);
      await db.user.update({ where: { id: provider.userId }, data: { password: hash } });
      await send(mixed());
      expect(await steps()).toHaveLength(1);
      const { deleteAccount, exportAccountData } = await import('@/lib/account');
      expect(JSON.stringify(await exportAccountData(provider.userId))).not.toMatch(
        /importRequest|fingerprint/i
      );
      expect(await deleteAccount({ userId: provider.userId, password: 'Password123' })).toEqual({
        status: 'deleted',
      });
      expect(await db.user.count({ where: { id: provider.userId } })).toBe(0);
      expect(await steps()).toEqual([]);
      expect(await db.importRequest.count({ where: { userId: stranger } })).toBe(2);
    });
  });
});
