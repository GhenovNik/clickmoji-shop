// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordImageProviderAttempt, recordTextProviderAttempt } from '@/lib/ai-pricing';
import { TINY_PNG_BASE64 } from '@/test/emoji-image-fixtures';
import {
  as,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
} from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';
import { acceptPictures, emptyPictureAccount } from '@/test/picture-account';

const fake = vi.hoisted(() => ({ google: vi.fn(), openai: vi.fn(), upload: vi.fn() }));
vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);
// Google is a fake in every test: nothing here is paid or leaves this computer.
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: fake.google };
  },
}));
vi.mock('openai', () => ({
  default: class {
    images = { generate: fake.openai };
  },
}));
vi.mock('@/lib/services/emoji-assets', async (original) => ({
  ...(await original<object>()),
  uploadEmojiImage: fake.upload,
}));

const RESERVED = 1_975_536;
const MODEL = 'gemini-nano-banana-2.1';
const UPLOADED = 'https://utfs.io/f/picture.webp';
const MARKER = 'секретное-слово-4711';

type Usage = Record<string, number>;
const usage = (candidates = 1_120, thoughts = 200, prompt = 80): Usage => ({
  promptTokenCount: prompt,
  candidatesTokenCount: candidates,
  thoughtsTokenCount: thoughts,
  totalTokenCount: prompt + candidates + thoughts,
});
const picture = (usageMetadata?: Usage) => ({
  candidates: [
    {
      finishReason: 'STOP',
      content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] },
    },
  ],
  usageMetadata,
});
const http = (status: number) => Object.assign(new Error(`${MARKER} of Google`), { status });

type Answer = { status: number; body: { error?: string; code?: string }; retryAfter?: string };
type Kind =
  'personal text' | 'personal photo' | 'emoji/generate' | 'pending-emoji' | 'family picture';
const KINDS: Kind[] = [
  'personal text',
  'personal photo',
  'emoji/generate',
  'pending-emoji',
  'family picture',
];
const FOUR = KINDS.filter((kind) => kind !== 'personal photo');
const isPersonal = (kind: Kind) => kind.startsWith('personal');
const OWNER: Record<Kind, string> = {
  'personal text': 'carl',
  'personal photo': 'carl',
  'emoji/generate': 'admin',
  'pending-emoji': 'anna',
  'family picture': 'boris',
};

const own = ownDatabase();

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('paid picture calls', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  let shared: Map<string, string>;
  let list: string;
  let logged: string[];

  beforeAll(async () => {
    const address = await own.create();
    h = openFamilyDatabase(address);
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-key');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'http://redis.invalid');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'x');
  }, 60_000);
  afterAll(() => own.remove({ 'the client of the test': () => h?.db.$disconnect() }));

  const setting = (name: string, value: string | undefined) => vi.stubEnv(name, value);
  beforeEach(async () => {
    for (const name of [
      'AI_PROVIDER',
      'AI_MONTHLY_BUDGET_USD',
      'AI_DAILY_CALLS_PER_USER',
      'AI_DAILY_CALLS_PER_ADMIN',
      'PERSONAL_EMOJI_ATTEMPTS_PER_MONTH',
      'PERSONAL_EMOJI_MONTHLY_BUDGET_USD',
      'GOOGLE_IMAGE_MODEL',
      'IMAGEN_MODEL',
      'GOOGLE_TEXT_MODEL',
    ]) {
      setting(name, '');
    }
    setting('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    shared = new Map();
    vi.stubGlobal('fetch', async (_address: string, init: { body: string }) => {
      const [command, key, value, ...rest] = JSON.parse(init.body) as string[];
      let result: unknown = null;
      if (command === 'MGET') result = [shared.get(key) ?? null];
      if (command === 'GET') result = shared.get(key) ?? null;
      if (command === 'DEL') result = Number(shared.delete(key));
      if (command === 'SET') {
        const taken = shared.has(key);
        const refused = (rest.includes('NX') && taken) || (rest.includes('XX') && !taken);
        if (!refused) shared.set(key, value);
        result = refused ? null : 'OK';
      }
      return Response.json({ result });
    });
    logged = [];
    for (const level of ['error', 'warn', 'log', 'info'] as const) {
      vi.spyOn(console, level).mockImplementation((...parts) => {
        logged.push(
          parts
            .map((part) =>
              part instanceof Error
                ? String(part.stack)
                : typeof part === 'string'
                  ? part
                  : JSON.stringify(part)
            )
            .join(' ')
        );
      });
    }
    fake.google.mockReset().mockImplementation(async () => picture(usage()));
    fake.openai.mockReset();
    fake.upload.mockReset().mockImplementation(async () => ({ imageUrl: UPLOADED }));
    await emptyPictureAccount(h.db);
    await h.db.$executeRaw`TRUNCATE TABLE family_removals`;
    await h.seedPeople();
    await acceptPictures(h.db);
    await makeFamily('anna', 'boris');
    list = await makeList('anna', 'Ужин', ['apple']);
  }, 30_000);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // The account as numbers.
  const calls = async () =>
    (
      await h.db.$queryRaw<
        Array<{
          state: string;
          recorded: number | null;
          reserved: number;
          kind: string;
          month: string;
        }>
      >`SELECT state, "recordedMicroUsd"::int AS recorded, "reservedMicroUsd"::int AS reserved, kind,
               to_char("monthStart", 'YYYY-MM') AS month
        FROM image_ai_calls ORDER BY number`
    ).map((row) => ({ ...row }));
  const months = async () =>
    Object.fromEntries(
      (
        await h.db.$queryRaw<Array<{ month: string; reserved: number; spent: number }>>`
          SELECT to_char("monthStart", 'YYYY-MM') AS month, "reservedMicroUsd"::int AS reserved,
                 "spentMicroUsd"::int AS spent
          FROM ai_monthly_budgets ORDER BY 1`
      ).map(({ month, ...sums }) => [month, sums])
    );
  const money = async () => {
    const all = Object.values(await months());
    return {
      reserved: all.reduce((sum, { reserved }) => sum + reserved, 0),
      spent: all.reduce((sum, { spent }) => sum + spent, 0),
    };
  };
  const units = async (userId: string) =>
    (await h.db.aiUsageCounter.findMany({ where: { userId } })).reduce(
      (sum, { count }) => sum + count,
      0
    );
  const place = async () =>
    (
      await h.db.$queryRaw<Array<{ taken: boolean }>>`
        SELECT "callId" IS NOT NULL AS taken FROM image_ai_call_place`
    )[0].taken;
  const attempts = async (userId: string) =>
    (
      await h.db.personalEmojiAttempt.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } })
    ).map(({ outcome }) => outcome);

  const answerOf = async (response: Response): Promise<Answer> => ({
    status: response.status,
    body: await response.json(),
    retryAfter: response.headers.get('retry-after') ?? undefined,
  });
  async function personalCall(
    userId: string,
    { photo = false, callId = randomUUID(), name = 'quince', bytes = Buffer.from('webp') } = {}
  ): Promise<Answer> {
    const { runImageAiCall } = await import('@/lib/image-ai-call');
    const { generateEmojiImage } = await import('@/lib/services/emoji-assets');
    const result = await runImageAiCall(
      { id: userId, role: 'USER' },
      'en',
      () =>
        generateEmojiImage({
          productName: name,
          personal: true,
          referenceJpeg: photo ? '/9j/4AAQ' : undefined,
        }),
      {
        personal: {
          callId,
          requestDigest: createHash('sha256').update(callId).digest('hex'),
          draft: async () => ({
            name,
            source: photo ? 'photo' : 'text',
            bytes: new Uint8Array(bytes),
          }),
        },
      }
    ).catch((error: Error & { kind?: string }) =>
      Response.json({ error: error.kind ?? error.name }, { status: 500 })
    );
    return result instanceof Response ? answerOf(result) : { status: 200, body: {} };
  }

  /** Everything that a press needs is there; the returned function is the press. */
  async function ready(kind: Kind): Promise<() => Promise<Answer>> {
    if (isPersonal(kind)) {
      return () => personalCall(OWNER[kind], { photo: kind === 'personal photo' });
    }
    if (kind === 'emoji/generate') {
      return () =>
        as('admin', async () => {
          const { POST } = await import('@/app/api/emoji/generate/route');
          return answerOf(
            await POST(request('POST', { productName: 'quince', model: 'gemini-x' }))
          );
        });
    }
    if (kind === 'pending-emoji') {
      const { offerPendingEmoji } = await import('@/lib/services/pending-emoji');
      const id = `own-${randomUUID()}`;
      await h.db.product.create({
        data: {
          id,
          name: id,
          nameEn: id,
          emoji: '',
          categoryId: 'home',
          isGlobal: false,
          createdById: 'anna',
          emojiPending: true,
        },
      });
      const { scope } = await offerPendingEmoji('anna', [id]);
      return () =>
        as('anna', async () => {
          const { POST } = await import('@/app/api/admin/products/pending-emoji/route');
          return answerOf(await POST(request('POST', { scope, productId: id })));
        });
    }
    const name = `Варенье ${randomUUID()}`;
    const draft = { nameRu: name, nameEn: name, categoryId: 'home' };
    const { status, body } = await familyApi('boris').createProduct(list, {
      productName: name,
      draft,
      confirmation: { name, rejected: [], draft },
    });
    expect(status, JSON.stringify([body, logged])).toBe(200);
    familyProductId = body.product.id;
    const step = { scope: body.emojiOffer.scope, productId: body.product.id };
    return () =>
      as('boris', async () => {
        const { POST } = await import('@/app/api/family/products/picture/route');
        return answerOf(await POST(request('POST', step)));
      });
  }
  let familyProductId: string;

  const BUSY = {
    status: 503,
    retryAfter: '30',
    body: {
      code: 'ai_busy',
      error: 'The AI is busy with another request. Please try again a little later.',
    },
  };
  const usedUp = (code: string) => ({
    status: 503,
    retryAfter: expect.stringMatching(/^\d{3,}$/),
    body: {
      code,
      error: expect.stringMatching(
        /(January|February|March|April|May|June|July|August|September|October|November|December) 1\b/
      ),
    },
  });

  /** Google answers only when the test says so. */
  function waitingGoogle() {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<unknown>();
    fake.google.mockImplementationOnce(async () => {
      asked.resolve();
      return answer.promise;
    });
    return { asked: asked.promise, answer };
  }
  /** Starts a call and returns when Google has its request. */
  async function running(press: () => Promise<Answer>) {
    const google = waitingGoogle();
    const answer = press();
    const early = await Promise.race([google.asked, answer]);
    expect(early, 'the call ended before Google was asked').toBeUndefined();
    return { answer, finish: google.answer.resolve, fail: google.answer.reject };
  }
  const expirePlace = () => h.db.$executeRaw`
    UPDATE image_ai_call_place SET "expiresAt" = now() AT TIME ZONE 'UTC' - interval '1 second'
    WHERE "callId" IS NOT NULL`;
  const at = (moment: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(moment) });
  const text = async (userId = 'dora', cost = usage(100, 0)) => {
    const { runTextAiCall } = await import('@/lib/text-ai-call');
    const send = vi.fn(async () => {
      recordTextProviderAttempt({
        model: 'gemini-helium',
        promptChars: 5,
        outcome: 'ok',
        usageMetadata: cost,
      });
      return 'text';
    });
    const result = await runTextAiCall({ id: userId, role: 'USER' }, 'en', send, { prompt: 'x' });
    return {
      sent: send.mock.calls.length,
      answer: result instanceof Response ? await answerOf(result) : result,
    };
  };
  const textCeiling = async () => {
    const { estimateTextCallCeilingMicroUsd } = await import('@/lib/ai-pricing');
    return Number(estimateTextCallCeilingMicroUsd({ prompt: 'x' }));
  };
  const usd = (micro: number) =>
    `${Math.floor(micro / 1_000_000)}.${String(micro % 1_000_000).padStart(6, '0')}`;

  /** The 50 seconds of a call pass when the returned function is called. */
  function endOfTime() {
    const real = globalThis.setTimeout;
    let end = () => {};
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      run: () => void,
      ms: number,
      ...rest: unknown[]
    ) => {
      if (ms !== 50_000) return real(run, ms, ...rest);
      end = run;
      return real(() => {}, 0);
    }) as typeof setTimeout);
    return () => end();
  }

  type Work = (tx: Prisma.TransactionClient) => Promise<unknown>;
  /** The client of the application; `run` gets the transaction with this number, from now on. */
  async function interceptTransaction(
    number: number,
    run: (real: () => Promise<unknown>, work: Work) => Promise<unknown>
  ) {
    const { prisma } = await import('@/lib/prisma');
    await prisma.$queryRaw`SELECT 1`;
    const client = (globalThis as unknown as { prisma: { $transaction: unknown } }).prisma;
    const real = client.$transaction as (...args: unknown[]) => Promise<unknown>;
    let seen = 0;
    client.$transaction = function (this: unknown, ...args: unknown[]) {
      seen += 1;
      const start = () => real.apply(client, args);
      return seen === number ? run(start, args[0] as Work) : start();
    };
    return {
      seen: () => seen,
      restore: () => {
        client.$transaction = real;
      },
    };
  }
  /** The database commits, and its answer does not come. */
  const loseAnswer = (number: number) =>
    interceptTransaction(number, async (real) => {
      await real();
      throw new Error(`${MARKER} of Prisma: connection lost`);
    });

  describe('AC-1 the model and the settings of a personal picture', () => {
    it.each(['personal text', 'personal photo'] as const)(
      'AC-1 %s: only 2.1 is called and 1,975,536 is reserved, whatever the settings name',
      async (kind) => {
        setting('GOOGLE_IMAGE_MODEL', 'gemini-3.1-flash-image');
        setting('AI_PROVIDER', 'gpt-image');
        const call = await running(await ready(kind));
        expect(await money()).toEqual({ reserved: RESERVED, spent: 0 });
        call.finish(picture(usage()));
        expect((await call.answer).status).toBe(200);
        expect(fake.google).toHaveBeenCalledTimes(1);
        const [sent] = fake.google.mock.calls[0];
        expect(sent.model).toBe(MODEL);
        expect(sent.config).toEqual({
          candidateCount: 1,
          responseModalities: ['IMAGE'],
          imageConfig: { aspectRatio: '1:1', imageSize: '1K' },
          abortSignal: expect.any(AbortSignal),
        });
        expect(fake.openai).not.toHaveBeenCalled();
      }
    );

    it('AC-1 a model in the body of a request does not reach Google', async () => {
      expect((await (await ready('emoji/generate'))()).status).toBe(200);
      expect(fake.google.mock.calls[0][0].model).toBe('gemini-3.1-flash-lite-image');
    });

    it.each([
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', 'ten', 503],
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '-1', 503],
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '1.5', 503],
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '+1', 503],
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '1e3', 503],
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '9007199254740992', 503],
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '9007199254740993', 503],
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '9'.repeat(400), 503],
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '0', 403],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', '6 USD', 503],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', '-6', 503],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', '+6', 503],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', '6e0', 503],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', '6.0000001', 503],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', '9007199254740993', 503],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', '9'.repeat(400), 503],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', '0', 403],
      ['AI_MONTHLY_BUDGET_USD', 'x', 503],
      ['AI_MONTHLY_BUDGET_USD', '9007199254740993', 503],
      ['AI_MONTHLY_BUDGET_USD', '9'.repeat(400), 503],
    ])('AC-1 %s=%s refuses without a call', async (name, value, status) => {
      setting(name, value);
      const before = await h.stateOf();
      expect((await personalCall('carl')).status).toBe(status);
      expect(fake.google).not.toHaveBeenCalled();
      expect(await h.stateOf()).toEqual(before);
      expect(logged.join('\n')).not.toContain(value === '0' ? MARKER : `"${value}"`);
      // The present routes do not know the settings of personal pictures.
      if (name.startsWith('PERSONAL')) {
        expect((await (await ready('emoji/generate'))()).status).toBe(200);
      }
    });

    it.each([undefined, '', ' 10 '])('AC-1 attempts=%j allow ten in a month', async (value) => {
      setting('PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', value);
      for (let i = 0; i < 10; i += 1) expect((await personalCall('carl')).status).toBe(200);
      expect(await personalCall('carl')).toEqual(usedUp('personal_attempts_used_up'));
      expect(fake.google).toHaveBeenCalledTimes(10);
      // The attempts belong to one person.
      expect((await personalCall('dora')).status).toBe(200);
    });

    it('AC-1 attempts=9007199254740991 is the largest number that is read', async () => {
      setting('PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '9007199254740991');
      expect((await personalCall('carl')).status).toBe(200);
    });

    it.each(['9007199254740992', '9007199254740993', '9'.repeat(400), '-1', '1.5', '1e3'])(
      'AC-1 a daily limit of %s means the default',
      async (value) => {
        setting('AI_DAILY_CALLS_PER_USER', value);
        const windowStart = new Date(new Date().setUTCHours(0, 0, 0, 0));
        await h.db.aiUsageCounter.create({ data: { userId: 'carl', windowStart, count: 29 } });
        expect((await personalCall('carl')).status).toBe(200);
        expect((await personalCall('carl')).status).toBe(429);
        expect(fake.google).toHaveBeenCalledTimes(1);
      }
    );

    it('AC-1 a daily limit of 9007199254740991 is kept', async () => {
      setting('AI_DAILY_CALLS_PER_USER', '9007199254740991');
      const windowStart = new Date(new Date().setUTCHours(0, 0, 0, 0));
      await h.db.aiUsageCounter.create({ data: { userId: 'carl', windowStart, count: 30 } });
      expect((await personalCall('carl')).status).toBe(200);
      expect(await units('carl')).toBe(31);
    });

    it('AC-1 a guest gets no picture', async () => {
      const { runImageAiCall } = await import('@/lib/image-ai-call');
      const result = await runImageAiCall(
        { id: 'dora', role: 'USER', isGuest: true },
        'en',
        fake.google
      );
      expect((result as Response).status).toBe(403);
      expect(fake.google).not.toHaveBeenCalled();
    });
  });

  describe('AC-2 (a) two calls at once', () => {
    const pairs = FOUR.flatMap((first) => FOUR.map((second) => [first, second] as const));

    it.each(pairs)(
      'AC-2 (a) %s and %s: one goes to Google, the other hears «busy»',
      async (a, b) => {
        const presses = [await ready(a), await ready(b)];
        const google = waitingGoogle();
        // Both wait for the place, so neither has seen what the other took.
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const holder = h.db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM image_ai_call_place FOR UPDATE`;
            held.resolve();
            await release.promise;
          },
          { timeout: 15_000 }
        );
        await held.promise;
        const answers = presses.map((press) => press());
        await h.waitForLocks(2);
        release.resolve();
        await holder;
        await google.asked;
        const loser = await Promise.race(
          answers.map(async (answer, i) => ({ i, answer: await answer }))
        );
        expect(loser.answer).toEqual(BUSY);
        expect(fake.google).toHaveBeenCalledTimes(1);
        expect(await calls()).toHaveLength(1);
        google.answer.resolve(picture(usage()));
        expect((await answers[1 - loser.i]).status).toBe(200);
        expect(await calls()).toMatchObject([{ state: 'settled' }]);
        // Nothing was used up by the busy answer: the same press now makes its picture.
        expect((await presses[loser.i]()).status).toBe(200);
        expect(fake.google).toHaveBeenCalledTimes(2);
      }
    );

    it.each(FOUR)('AC-2 (a) a busy answer changes no row: %s', async (kind) => {
      const second = await ready(kind);
      const first = await running(() => personalCall('dora'));
      const before = [await h.stateOf(), [...shared]];
      expect(await second()).toEqual(BUSY);
      expect([await h.stateOf(), [...shared]]).toEqual(before);
      first.finish(picture(usage()));
      expect((await first.answer).status).toBe(200);
    });

    it('AC-2 (a) one person twice with one attempt left', async () => {
      setting('PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '1');
      const first = await running(() => personalCall('carl'));
      expect(await personalCall('carl')).toEqual(BUSY);
      first.finish(picture(usage()));
      await first.answer;
      expect(await personalCall('carl')).toEqual(usedUp('personal_attempts_used_up'));
      expect(fake.google).toHaveBeenCalledTimes(1);
      expect(await attempts('carl')).toEqual(['stored']);
    });

    it('AC-2 (a) the same press twice: one call, also when the second comes later', async () => {
      const callId = randomUUID();
      const first = await running(() => personalCall('carl', { callId }));
      expect(await personalCall('carl', { callId })).toEqual(BUSY);
      first.finish(picture(usage()));
      expect((await first.answer).status).toBe(200);
      const before = await h.stateOf();
      expect((await personalCall('carl', { callId })).status).toBe(409);
      expect((await personalCall('dora', { callId })).status).toBe(409);
      expect(await h.stateOf()).toEqual(before);
      expect(fake.google).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', 'personal_share_used_up'],
      ['AI_MONTHLY_BUDGET_USD', 'ai_month_used_up'],
    ])('AC-2 (a) room for exactly one reservation in %s', async (name, code) => {
      setting(name, usd(RESERVED - 1));
      expect(await personalCall('carl')).toEqual(usedUp(code));
      expect(await calls()).toEqual([]);
      setting(name, usd(RESERVED));
      const first = await running(() => personalCall('carl'));
      expect(await personalCall('dora')).toEqual(BUSY);
      first.finish(picture(usage()));
      expect((await first.answer).status).toBe(200);
      expect(await personalCall('dora')).toEqual(usedUp(code));
      expect(fake.google).toHaveBeenCalledTimes(1);
    });

    it('AC-2 (a) a text at the same time needs its own room in the month', async () => {
      const ceiling = await textCeiling();
      setting('AI_MONTHLY_BUDGET_USD', usd(RESERVED + ceiling - 1));
      const first = await running(() => personalCall('carl'));
      expect(await text()).toEqual({ sent: 0, answer: BUSY });
      expect(await units('dora')).toBe(0);
      setting('AI_MONTHLY_BUDGET_USD', usd(RESERVED + ceiling));
      expect(await text()).toEqual({ sent: 1, answer: 'text' });
      first.finish(picture(usage()));
      expect((await first.answer).status).toBe(200);
    });

    it('AC-2 (a) the two sides of the turn of a month', async () => {
      at('2026-12-31T23:59:59.900Z');
      const first = await running(() => personalCall('carl'));
      vi.setSystemTime(new Date('2027-01-01T00:00:00.100Z'));
      expect(await personalCall('dora')).toEqual(BUSY);
      first.finish(picture(usage()));
      expect((await first.answer).status).toBe(200);
      expect((await personalCall('dora')).status).toBe(200);
      expect(await calls()).toMatchObject([{ month: '2026-12' }, { month: '2027-01' }]);
      expect(await months()).toEqual({
        '2026-12': { reserved: 0, spent: 35_220 },
        '2027-01': { reserved: 0, spent: 35_220 },
      });
    });
  });

  describe('AC-2 (a) the moment of a call is the one in which it gets the place', () => {
    const windows = async (userId: string) =>
      (
        await h.db.aiUsageCounter.findMany({ where: { userId }, orderBy: { windowStart: 'asc' } })
      ).map(({ windowStart, count }) => [windowStart.toISOString().slice(0, 10), count]);
    const attemptMonths = async () =>
      (await h.db.personalEmojiAttempt.findMany()).map(({ monthStart }) =>
        monthStart.toISOString().slice(0, 7)
      );
    /** Another connection holds the place from `before` to `after`, and `press` waits for it. */
    async function overTheTurn<T>(before: string, after: string, press: () => Promise<T>) {
      at(before);
      const { pressed } = await h.db.$transaction(async (other) => {
        await other.$queryRaw`SELECT id FROM image_ai_call_place WHERE id = 1 FOR UPDATE`;
        const pressed = press();
        await vi.waitFor(async () => {
          const [{ waiting }] = await h.db.$queryRaw<Array<{ waiting: number }>>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          expect(waiting).toBe(1);
        });
        vi.setSystemTime(new Date(after));
        return { pressed };
      });
      return pressed;
    }
    // Half a minute before: `vi.waitFor` moves the faked clock on while it waits, and a call that has
    // waited for more than a minute is not sent.
    const TURNS = [
      ['a month', '2026-12-31T23:59:30Z', '2027-01-01T00:00:00.100Z', '2027-01', '2027-01-01'],
      ['a day', '2026-12-26T23:59:30Z', '2026-12-27T00:00:00.100Z', '2026-12', '2026-12-27'],
    ] as const;

    it.each(TURNS)('AC-2 (a) over the turn of %s', async (_turn, before, after, month, day) => {
      expect((await overTheTurn(before, after, () => personalCall('carl'))).status).toBe(200);
      expect(await calls()).toMatchObject([{ month, state: 'settled' }]);
      expect(await months()).toEqual({ [month]: { reserved: 0, spent: 35_220 } });
      expect(await attemptMonths()).toEqual([month]);
      expect(await windows('carl')).toEqual([[day, 1]]);
    });

    it.each(TURNS)(
      'AC-2 (a) a cancel gives back the unit of the right day over the turn of %s',
      async (_turn, before, after, month, day) => {
        const { runImageAiCall } = await import('@/lib/image-ai-call');
        const yesterday = new Date(`${before.slice(0, 10)}T00:00:00Z`);
        await h.db.aiUsageCounter.create({
          data: { userId: 'dora', windowStart: yesterday, count: 3 },
        });
        const refusal = new Response(null, { status: 418 });
        const press = () =>
          runImageAiCall({ id: 'dora', role: 'USER' }, 'en', fake.google, {
            beforeOperation: async () => refusal,
          });
        expect(await overTheTurn(before, after, press)).toBe(refusal);
        expect(await months()).toEqual({ [month]: { reserved: 0, spent: 0 } });
        expect(await windows('dora')).toEqual([
          [before.slice(0, 10), 3],
          [day, 0],
        ]);
      }
    );

    it('AC-2 (a) the share, the attempts and the date of a refusal are of the new month', async () => {
      setting('PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '1');
      setting('PERSONAL_EMOJI_MONTHLY_BUDGET_USD', usd(RESERVED));
      at('2026-12-31T12:00:00Z');
      expect((await personalCall('carl')).status).toBe(200);
      const [, before, after] = TURNS[0];
      expect((await overTheTurn(before, after, () => personalCall('carl'))).status).toBe(200);
      const refused = await personalCall('carl');
      expect(refused).toEqual(usedUp('personal_share_used_up'));
      expect(refused.body.error).toContain('February 1');
    });

    it('AC-2 (a) (d) a taking whose answer is lost gives back the unit of its own day', async () => {
      const [, before, after] = TURNS[1];
      const lost = await loseAnswer(1);
      const refused = await overTheTurn(before, after, () => personalCall('carl'));
      lost.restore();
      expect(refused.status).toBe(503);
      expect(await calls()).toMatchObject([{ state: 'cancelled', recorded: 0 }]);
      expect(await windows('carl')).toEqual([['2026-12-27', 0]]);
    });
  });

  describe('AC-3 an operation that throws at once', () => {
    it.each([
      ['before the sending', false, 'cancelled'],
      ['after the sending', true, 'unknown'],
    ])('AC-3 %s: the call is recorded and the place is free', async (_name, sent, state) => {
      const { runImageAiCall } = await import('@/lib/image-ai-call');
      const { markImageRequestSent } = await import('@/lib/ai-pricing');
      const error = new Error('at once');
      const calling = runImageAiCall({ id: 'dora', role: 'USER' }, 'en', () => {
        if (sent) markImageRequestSent();
        throw error;
      });
      await expect(calling).rejects.toBe(error);
      const [call] = await calls();
      expect(call).toMatchObject({ state, recorded: sent ? call.reserved : 0 });
      expect(await money()).toEqual({ reserved: 0, spent: call.recorded });
      expect([await place(), await units('dora')]).toEqual([false, 1]);
    });
  });

  describe('AC-2 (a) what counts', () => {
    it('AC-2 (a) an attempt that was billed counts, also without a picture; a free one does not', async () => {
      setting('PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '1');
      fake.google.mockRejectedValueOnce(http(500));
      expect((await personalCall('carl')).status).toBe(500);
      expect(await attempts('carl')).toEqual(['not_billed']);
      fake.google.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect((await personalCall('carl')).status).toBe(500);
      expect(await attempts('carl')).toEqual(['not_billed', 'failed']);
      expect(await personalCall('carl')).toEqual(usedUp('personal_attempts_used_up'));
      expect((await personalCall('dora')).status).toBe(200);
    });

    it('AC-2 (a) the share holds only personal pictures', async () => {
      setting('PERSONAL_EMOJI_MONTHLY_BUDGET_USD', usd(RESERVED));
      expect((await (await ready('emoji/generate'))()).status).toBe(200);
      expect((await personalCall('carl')).status).toBe(200);
      expect(await personalCall('dora')).toEqual(usedUp('personal_share_used_up'));
    });

    it.each([
      ['PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '1', 'personal_attempts_used_up'],
      ['PERSONAL_EMOJI_MONTHLY_BUDGET_USD', usd(RESERVED), 'personal_share_used_up'],
    ])('AC-2 (a) %s begins anew with the month', async (name, value, code) => {
      setting(name, value);
      at('2026-12-31T12:00:00Z');
      expect((await personalCall('carl')).status).toBe(200);
      expect(await personalCall('carl')).toEqual(usedUp(code));
      vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
      expect((await personalCall('carl')).status).toBe(200);
    });

    it.each(KINDS)('AC-2 (a) %s: a used up day refuses and takes nothing', async (kind) => {
      setting('AI_DAILY_CALLS_PER_USER', '1');
      setting('AI_DAILY_CALLS_PER_ADMIN', '1');
      const press = await ready(kind);
      await h.db.aiUsageCounter.create({
        data: {
          userId: OWNER[kind],
          windowStart: new Date(new Date().setUTCHours(0, 0, 0, 0)),
          count: 1,
        },
      });
      const before = await h.stateOf();
      expect((await press()).status).toBe(429);
      expect(await h.stateOf()).toEqual(before);
      expect(fake.google).not.toHaveBeenCalled();
    });

    it('AC-2 (a) a taking that waits for the commands of the owner does not hold the place', async () => {
      const press = await h.db.$transaction(async (owner) => {
        await owner.$executeRaw`LOCK TABLE ai_monthly_budgets IN SHARE ROW EXCLUSIVE MODE`;
        const pressed = personalCall('carl');
        await vi.waitFor(async () => {
          const [{ waiting }] = await h.db.$queryRaw<Array<{ waiting: number }>>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          expect(waiting).toBe(1);
        });
        const free = await owner.$queryRaw<unknown[]>`
          SELECT id FROM image_ai_call_place WHERE id = 1 FOR UPDATE SKIP LOCKED`;
        expect(free).toHaveLength(1);
        return { pressed };
      });
      expect((await press.pressed).status).toBe(200);
    });
  });

  describe('AC-2 (b) the holder dies', () => {
    it.each(FOUR)('AC-2 (b) %s: busy before the term, one full record after it', async (kind) => {
      at('2026-12-31T23:00:00Z');
      await running(await ready(kind));
      const reserved = (await calls())[0].reserved;
      expect(await personalCall('dora')).toEqual(BUSY);
      vi.setSystemTime(new Date('2027-01-01T01:00:00Z'));
      await expirePlace();
      const google = waitingGoogle();
      const two = [personalCall('dora'), personalCall('dora')];
      await Promise.race([google.asked, Promise.all(two)]);
      expect(fake.google, 'the expired place was not freed').toHaveBeenCalledTimes(2);
      expect(await Promise.race(two)).toEqual(BUSY);
      google.answer.resolve(picture(usage()));
      await Promise.all(two);
      expect(await calls()).toMatchObject([
        { state: 'unknown', recorded: reserved, month: '2026-12' },
        { state: 'settled', recorded: 35_220, month: '2027-01' },
      ]);
      expect(await months()).toEqual({
        '2026-12': { reserved: 0, spent: reserved },
        '2027-01': { reserved: 0, spent: 35_220 },
      });
      if (isPersonal(kind)) expect(await attempts('carl')).toEqual(['failed']);
      expect(logged.filter((line) => line === 'image_call_expired')).toHaveLength(1);
    });

    it('AC-2 (b) the record stays also when the next call is refused', async () => {
      setting('PERSONAL_EMOJI_MONTHLY_BUDGET_USD', usd(RESERVED * 2 - 1));
      await running(() => personalCall('carl'));
      await expirePlace();
      expect(await personalCall('dora')).toEqual(usedUp('personal_share_used_up'));
      expect(await calls()).toMatchObject([{ state: 'unknown', recorded: RESERVED }]);
      expect(await money()).toEqual({ reserved: 0, spent: RESERVED });
      expect(await place()).toBe(false);
      expect(fake.google).toHaveBeenCalledTimes(1);
    });
  });

  describe('AC-2 (c) a late answer', () => {
    const LATE = {
      'less usage': { answer: picture(usage()), adds: false },
      'more usage': { answer: picture(usage(70_000)), adds: true },
      'a 5xx': { answer: http(503), adds: false },
    };
    const SITUATIONS = [
      'an expired place',
      'a new holder',
      'a new month',
      'a deleted account',
    ] as const;
    const cases = FOUR.flatMap((kind) =>
      SITUATIONS.flatMap((situation) =>
        (Object.keys(LATE) as (keyof typeof LATE)[]).map((late) => [kind, late, situation] as const)
      )
    );

    it.each(cases)('AC-2 (c) %s: %s after %s', async (kind, late, situation) => {
      at('2026-12-31T23:00:00Z');
      const { answer, adds } = LATE[late];
      const call = await running(await ready(kind));
      const [{ reserved }] = await calls();
      const { callId } = await h.db.imageAiCall.findFirstOrThrow();
      if (situation === 'a new month') vi.setSystemTime(new Date('2027-01-01T01:00:00Z'));
      if (situation === 'a deleted account') {
        // As every way to delete an account does it: the family first.
        await h.db.$executeRaw`DELETE FROM family_members WHERE "userId" = ${OWNER[kind]}`;
        await h.db.$executeRaw`DELETE FROM users WHERE id = ${OWNER[kind]}`;
      }
      await expirePlace();
      const next = await running(() => personalCall('dora'));
      if (situation !== 'a new holder') {
        next.finish(picture(usage()));
        await next.answer;
      }
      const holder = await h.db.imageAiCallPlace.findFirstOrThrow();
      const uploads = fake.upload.mock.calls.length;

      if (answer instanceof Error) call.fail(answer);
      else call.finish(answer);
      expect((await call.answer).status).toBeGreaterThanOrEqual(404);
      expect(fake.upload).toHaveBeenCalledTimes(uploads);
      const after = await h.stateOf();
      const [record] = await calls();
      if (adds) {
        expect(record).toMatchObject({ state: 'settled', month: '2026-12' });
        expect(record.recorded).toBeGreaterThan(reserved);
      } else {
        expect(record).toMatchObject({ state: 'unknown', recorded: reserved, month: '2026-12' });
      }
      const inMonth = (await calls())
        .filter(({ month }) => month === '2026-12')
        .reduce((sum, { recorded }) => sum + (recorded ?? 0), 0);
      expect((await months())['2026-12'].spent).toBe(inMonth);
      expect(await h.db.imageAiCallPlace.findFirstOrThrow()).toEqual(holder);
      if (isPersonal(kind)) {
        expect(await attempts('carl')).toEqual(situation === 'a deleted account' ? [] : ['failed']);
        expect(await h.db.personalEmojiDraft.count({ where: { userId: 'carl' } })).toBe(0);
      }

      // The same end again changes nothing.
      const { endImageCall } = await import('@/lib/image-ai-account');
      const costMicroUsd = BigInt(late === 'a 5xx' ? 0 : adds ? record.recorded! : 35_220);
      const again = endImageCall(callId, { state: 'settled', costMicroUsd, billed: true });
      expect(await again.catch(() => 'the database refused')).toBe('late');
      expect(await h.stateOf()).toEqual(after);
      if (situation === 'a new holder') {
        next.finish(picture(usage()));
        expect((await next.answer).status).toBe(200);
      }
    });
  });

  describe('AC-2 (c) a late answer after a timeout that could not be recorded', () => {
    const LATE = {
      'a cost above the reservation': { answer: picture(usage(70_000)), above: true },
      'a cost below it': { answer: picture(usage()), above: false },
      'a 5xx': { answer: http(503), above: false },
    };
    const SITUATIONS = [
      'alone',
      'after the expired place',
      'with a new holder',
      'in a new month',
      'after the account is deleted',
    ] as const;
    const cases = (['personal text', 'pending-emoji'] as const).flatMap((kind) =>
      SITUATIONS.flatMap((situation) =>
        (Object.keys(LATE) as (keyof typeof LATE)[]).map((late) => [kind, late, situation] as const)
      )
    );

    it.each(cases)('AC-2 (c) %s: %s, %s', async (kind, late, situation) => {
      at('2026-12-31T23:00:00Z');
      const { answer, above } = LATE[late];
      const press = await ready(kind);
      const timeIsOver = endOfTime();
      const call = await running(press);
      const [{ reserved }] = await calls();
      const { callId } = await h.db.imageAiCall.findFirstOrThrow();
      const broken = [
        await interceptTransaction(1, async () => Promise.reject(new Error(MARKER))),
        await interceptTransaction(2, async () => Promise.reject(new Error(MARKER))),
      ];
      timeIsOver();
      expect((await call.answer).status).toBeGreaterThanOrEqual(500);
      broken.reverse().forEach(({ restore }) => restore());
      expect(await calls()).toMatchObject([{ state: 'open', recorded: null }]);

      if (situation === 'in a new month') vi.setSystemTime(new Date('2027-01-01T01:00:00Z'));
      if (situation === 'after the account is deleted') {
        await h.db.$executeRaw`DELETE FROM family_members WHERE "userId" = ${OWNER[kind]}`;
        await h.db.$executeRaw`DELETE FROM users WHERE id = ${OWNER[kind]}`;
      }
      let next: Awaited<ReturnType<typeof running>> | undefined;
      if (situation !== 'alone' && situation !== 'after the account is deleted') {
        await expirePlace();
        next = await running(() => personalCall('dora'));
        if (situation !== 'with a new holder') {
          next.finish(picture(usage()));
          expect((await next.answer).status).toBe(200);
        }
      }
      const holder = await h.db.imageAiCallPlace.findFirstOrThrow();

      // The late answer takes two steps: the end as unknown, and the proven cost.
      const steps = await interceptTransaction(0, (real) => real());
      if (answer instanceof Error) call.fail(answer);
      else call.finish(answer);
      await vi.waitFor(() => expect(steps.seen()).toBe(2));
      steps.restore();
      const { endImageCall } = await import('@/lib/image-ai-account');
      expect(await endImageCall(callId, { state: 'unknown' })).toBe('late');

      const [record, ...others] = await calls();
      expect(record).toMatchObject({ state: above ? 'settled' : 'unknown', month: '2026-12' });
      if (above) expect(record.recorded).toBeGreaterThan(reserved);
      else expect(record.recorded).toBe(reserved);
      expect(others).toHaveLength(next ? 1 : 0);
      const recordedIn = (month: string) =>
        [record, ...others]
          .filter((row) => row.month === month)
          .reduce((sum, { recorded }) => sum + (recorded ?? 0), 0);
      for (const [month, { reserved: open, spent }] of Object.entries(await months())) {
        expect(spent).toBe(recordedIn(month));
        expect(open).toBe(situation === 'with a new holder' ? RESERVED : 0);
      }
      if (next) expect(await h.db.imageAiCallPlace.findFirstOrThrow()).toEqual(holder);
      else expect(await place()).toBe(false);
      expect(fake.upload).not.toHaveBeenCalled();
      expect(logged.filter((line) => line === 'image_call_above_reservation')).toHaveLength(
        above ? 1 : 0
      );
      const deleted = situation === 'after the account is deleted';
      expect(await units(OWNER[kind])).toBe(deleted ? 0 : 1);
      if (isPersonal(kind)) {
        expect(await attempts('carl')).toEqual(deleted ? [] : ['failed']);
        expect(await h.db.personalEmojiDraft.count({ where: { userId: 'carl' } })).toBe(0);
      }

      // Both steps again change nothing.
      const after = await h.stateOf();
      const costMicroUsd = BigInt(above ? record.recorded! : 0);
      expect(await endImageCall(callId, { state: 'unknown' })).toBe('late');
      expect(await endImageCall(callId, { state: 'settled', costMicroUsd, billed: !!above })).toBe(
        'late'
      );
      expect(await h.stateOf()).toEqual(after);
      if (situation === 'with a new holder') {
        next!.finish(picture(usage()));
        expect((await next!.answer).status).toBe(200);
      }
    });
  });

  it.each([
    ['above the reservation', 70_000, 1],
    ['below it', undefined, 0],
  ])(
    'AC-2 (c) a late cost %s has its code also when no recording succeeds',
    async (_name, tokens, codes) => {
      const press = await ready('personal text');
      const timeIsOver = endOfTime();
      const call = await running(press);
      // From here every transaction fails: two of the timeout and two of the late answer.
      const { prisma } = await import('@/lib/prisma');
      await prisma.$queryRaw`SELECT 1`;
      const client = (globalThis as unknown as { prisma: { $transaction: unknown } }).prisma;
      const real = client.$transaction;
      const tries = vi.fn(async () => Promise.reject(new Error(MARKER)));
      client.$transaction = tries;
      try {
        timeIsOver();
        expect((await call.answer).status).toBeGreaterThanOrEqual(500);
        expect(tries).toHaveBeenCalledTimes(2);
        call.finish(picture(usage(tokens)));
        await vi.waitFor(() => expect(tries).toHaveBeenCalledTimes(4));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(tries).toHaveBeenCalledTimes(4);
      } finally {
        client.$transaction = real;
      }
      expect(logged.filter((line) => line === 'image_call_above_reservation')).toHaveLength(codes);
      expect(await calls()).toMatchObject([{ state: 'open', recorded: null }]);
      expect(await h.db.personalEmojiDraft.count()).toBe(0);
      expect(fake.upload).not.toHaveBeenCalled();
    }
  );

  it('AC-2 (b) the step of the expired place does not end a call within its term', async () => {
    const { endImageCall } = await import('@/lib/image-ai-account');
    const call = await running(() => personalCall('carl'));
    const { callId } = await h.db.imageAiCall.findFirstOrThrow();
    const before = await h.stateOf();
    expect(await endImageCall(callId, { state: 'unknown' }, { onlyExpired: true })).toBe('nothing');
    expect(await h.stateOf()).toEqual(before);
    call.finish(picture(usage()));
    expect((await call.answer).status).toBe(200);
  });

  it('AC-2 (c) a call that was given back never gets a cost', async () => {
    const { runImageAiCall } = await import('@/lib/image-ai-call');
    const { endImageCall } = await import('@/lib/image-ai-account');
    await runImageAiCall({ id: 'dora', role: 'USER' }, 'en', fake.google, {
      beforeOperation: async () => new Response(null, { status: 418 }),
    });
    const { callId } = await h.db.imageAiCall.findFirstOrThrow();
    const before = await h.stateOf();
    const late = endImageCall(callId, { state: 'settled', costMicroUsd: BigInt(1), billed: true });
    expect(await late.catch(() => 'the database refused')).toBe('late');
    expect(await h.stateOf()).toEqual(before);
  });

  describe('AC-2 (d) the answer to a commit is lost', () => {
    const clean = { sums: { reserved: 0, spent: 35_220 }, units: 1 };

    it('AC-2 (d) of the taking: no call to Google and everything is given back', async () => {
      const lost = await loseAnswer(1);
      const answer = await personalCall('carl');
      lost.restore();
      expect(answer.status).toBe(503);
      expect(fake.google).not.toHaveBeenCalled();
      expect(await calls()).toMatchObject([{ state: 'cancelled', recorded: 0 }]);
      expect(await money()).toEqual({ reserved: 0, spent: 0 });
      expect([await units('carl'), await place()]).toEqual([0, false]);
      expect(await attempts('carl')).toEqual(['not_billed']);
      expect((await personalCall('carl')).status).toBe(200);
    });

    it('AC-2 (d) of the taking and of its cancelling: the same sums', async () => {
      const lost = await loseAnswer(1);
      const again = await loseAnswer(2);
      const answer = await personalCall('carl');
      again.restore();
      lost.restore();
      expect(answer.status).toBe(503);
      expect(await money()).toEqual({ reserved: 0, spent: 0 });
      expect(await units('carl')).toBe(0);
    });

    it('AC-2 (d) a second press with the same id does not cancel the call that runs', async () => {
      const callId = randomUUID();
      const first = await running(() => personalCall('carl', { callId }));
      const broken = await interceptTransaction(1, async () => {
        throw new Error('no connection');
      });
      expect((await personalCall('carl', { callId })).status).toBe(503);
      broken.restore();
      expect(await calls()).toMatchObject([{ state: 'open' }]);
      first.finish(picture(usage()));
      expect((await first.answer).status).toBe(200);
      expect(await money()).toEqual(clean.sums);
    });

    it('AC-2 (d) a taking that was rolled back does not cancel a second press with its id', async () => {
      const callId = randomUUID();
      let second: Awaited<ReturnType<typeof running>> | undefined;
      const broken = await interceptTransaction(1, async (_real, work) => {
        const { prisma } = await import('@/lib/prisma');
        const rollback = prisma.$transaction(async (tx) => {
          await work(tx);
          throw new Error('rolled back');
        });
        await expect(rollback).rejects.toThrow('rolled back');
        second = await running(() => personalCall('carl', { callId }));
        throw new Error('no connection');
      });
      expect((await personalCall('carl', { callId })).status).toBe(503);
      broken.restore();
      expect(await calls()).toMatchObject([{ state: 'open' }]);
      second!.finish(picture(usage()));
      expect((await second!.answer).status).toBe(200);
      expect(await money()).toEqual({ reserved: 0, spent: 35_220 });
      expect(await units('carl')).toBe(1);
    });

    it.each(KINDS)(
      'AC-2 (d) of the recording: %s keeps its picture and is counted once',
      async (kind) => {
        const press = await ready(kind);
        const spent = await money();
        const lost = await loseAnswer(2);
        const answer = await press();
        lost.restore();
        expect(answer.status).toBe(200);
        const [record] = await calls();
        expect(record.state).toBe('settled');
        expect(await money()).toEqual({ reserved: 0, spent: spent.spent + record.recorded! });
        expect(await units(OWNER[kind])).toBe(1);
        expect(await place()).toBe(false);
        if (isPersonal(kind)) expect(await attempts('carl')).toEqual(['stored']);
      }
    );

    it('AC-2 (d) of the late difference: added once', async () => {
      const call = await running(() => personalCall('carl'));
      await expirePlace();
      expect((await personalCall('dora')).status).toBe(200);
      const lost = await loseAnswer(1);
      call.finish(picture(usage(70_000)));
      expect((await call.answer).body.error).toBe('late');
      lost.restore();
      const [record, next] = await calls();
      expect(record.state).toBe('settled');
      expect(await money()).toEqual({ reserved: 0, spent: record.recorded! + next.recorded! });
    });

    it('AC-2 (d) of the expired place: recorded once', async () => {
      await running(() => personalCall('carl'));
      await expirePlace();
      const lost = await loseAnswer(1);
      expect((await personalCall('dora')).status).toBe(200);
      lost.restore();
      expect(await money()).toEqual({ reserved: 0, spent: RESERVED + 35_220 });
    });

    it('AC-2 (d) a recording that fails twice keeps the reservation until the place expires', async () => {
      const call = await running(() => personalCall('carl'));
      const broken = [
        await interceptTransaction(1, async () => Promise.reject(new Error(MARKER))),
        await interceptTransaction(2, async () => Promise.reject(new Error(MARKER))),
      ];
      call.finish(picture(usage()));
      expect((await call.answer).status).toBe(500);
      broken.reverse().forEach(({ restore }) => restore());
      expect(await money()).toEqual({ reserved: RESERVED, spent: 0 });
      expect(await personalCall('dora')).toEqual(BUSY);
      await expirePlace();
      expect((await personalCall('dora')).status).toBe(200);
      expect((await calls())[0]).toMatchObject({ state: 'unknown', recorded: RESERVED });
      expect(logged.join('\n')).toContain('image_call_not_recorded');
      expect(logged.join('\n')).not.toContain(MARKER);
    });
  });

  describe('AC-2 (e) the last question', () => {
    const nothingWasSent = async (userId: string) => {
      expect(fake.google).not.toHaveBeenCalled();
      expect(await calls()).toMatchObject([{ state: 'cancelled', recorded: 0 }]);
      expect(await money()).toEqual({ reserved: 0, spent: 0 });
      expect([await units(userId), await place()]).toEqual([0, false]);
    };
    const direct = async (beforeOperation: () => Promise<Response | void>) => {
      const { runImageAiCall } = await import('@/lib/image-ai-call');
      return runImageAiCall({ id: 'dora', role: 'USER' }, 'en', fake.google, { beforeOperation });
    };

    it('AC-2 (e) refuses by an answer', async () => {
      const refusal = new Response(null, { status: 418 });
      expect(await direct(async () => refusal)).toBe(refusal);
      await nothingWasSent('dora');
    });

    it('AC-2 (e) refuses by an error', async () => {
      const error = new Error('no');
      await expect(direct(() => Promise.reject(error))).rejects.toBe(error);
      await nothingWasSent('dora');
    });

    it('AC-2 (e) refuses also when the account of the refusal fails', async () => {
      const broken = await interceptTransaction(2, () => Promise.reject(new Error(MARKER)));
      const refusal = new Response(null, { status: 418 });
      expect(await direct(async () => refusal)).toBe(refusal);
      broken.restore();
      await nothingWasSent('dora');
    });

    it.each([
      [60_000, 1],
      [60_001, 0],
    ])('AC-2 (e) after %i ms of its place a call is sent %i times', async (wait, sent) => {
      const start = Date.now();
      at(new Date(start).toISOString());
      const calling = direct(async () => void vi.setSystemTime(start + wait));
      if (sent === 1) {
        await calling;
        expect(fake.google).toHaveBeenCalledTimes(1);
        return;
      }
      const answer = await calling;
      expect(answer).toBeInstanceOf(Response);
      expect(await answerOf(answer as Response)).toEqual(BUSY);
      await nothingWasSent('dora');
    });

    it.each(['the member has left', 'the product no longer waits'])(
      'AC-2 (e) the family route: %s',
      async (what) => {
        const press = await ready('family picture');
        const hook = await interceptTransaction(1, async (real) => {
          const taken = await real();
          if (what === 'the member has left') {
            await h.db.$executeRaw`DELETE FROM family_members WHERE "userId" = 'boris'`;
          } else {
            expect((await familyApi('anna').deleteProduct(familyProductId)).status).toBe(200);
          }
          return taken;
        });
        const answer = await press();
        hook.restore();
        expect(answer.status).toBe(404);
        await nothingWasSent('boris');
        expect([...shared.keys()].some((key) => key.includes(':attempt:'))).toBe(false);
      }
    );
  });

  describe('AC-3 what the end of a call costs', () => {
    type End = {
      answer: () => unknown;
      state: string;
      recorded: (reserved: number) => number;
      attempt: string;
      kept: boolean;
    };
    const free = (answer: () => unknown): End => ({
      answer,
      state: 'settled',
      recorded: () => 0,
      attempt: 'not_billed',
      kept: false,
    });
    const unknown = (answer: () => unknown, kept = false): End => ({
      answer,
      state: 'unknown',
      recorded: (reserved) => reserved,
      attempt: kept ? 'stored' : 'failed',
      kept,
    });
    // By the rates of the model: 80 input, 1,120 image and 200 thinking tokens.
    const cheap = (kind: Kind) =>
      (isPersonal(kind) ? 80 * 1.5 + 200 * 7.5 : 80 * 0.25 + 200 * 1.5) + 33_600;
    const ENDS: Record<string, (kind: Kind) => End> = {
      'an HTTP 400': () => free(() => http(400)),
      'an HTTP 429': () => free(() => http(429)),
      'an HTTP 500': () => free(() => http(500)),
      'an HTTP 599': () => free(() => http(599)),
      'a picture': (kind) => ({
        answer: () => picture(usage()),
        state: 'settled',
        recorded: () => cheap(kind),
        attempt: 'stored',
        kept: true,
      }),
      'a refused picture with its usage': (kind) => ({
        answer: () => ({
          candidates: [{ finishReason: 'IMAGE_SAFETY' }],
          usageMetadata: usage(0, 200),
        }),
        state: 'settled',
        recorded: () => cheap(kind) - 33_600,
        attempt: 'failed',
        kept: false,
      }),
      'a blocked prompt without a usage report': () => ({
        answer: () => ({ promptFeedback: { blockReason: 'SAFETY' } }),
        state: 'settled',
        recorded: () => 0,
        attempt: 'failed',
        kept: false,
      }),
      'no candidates, no reason and no usage report': () => unknown(() => ({})),
      'a picture without a usage report': () => unknown(() => picture(), true),
      'a picture with a usage report of zeros': () => unknown(() => picture(usage(0, 0, 0)), true),
      'a broken connection': () => unknown(() => new TypeError('fetch failed')),
      'an unreadable answer': () => unknown(() => new SyntaxError(MARKER)),
    };
    const cases = KINDS.flatMap((kind) => Object.keys(ENDS).map((end) => [kind, end] as const));

    it.each(cases)('AC-3 %s: %s', async (kind, name) => {
      const end = ENDS[name](kind);
      const press = await ready(kind);
      fake.google.mockImplementationOnce(async () => {
        const answer = end.answer();
        if (answer instanceof Error) throw answer;
        return answer;
      });
      const answer = await press();
      expect(answer.status === 200).toBe(end.kept);
      expect(fake.google).toHaveBeenCalledTimes(1);
      const [record] = await calls();
      const recorded = end.recorded(record.reserved);
      expect(record).toMatchObject({ state: end.state, recorded });
      expect(await money()).toEqual({ reserved: 0, spent: recorded });
      expect([await units(OWNER[kind]), await place()]).toEqual([1, false]);
      if (isPersonal(kind)) expect(await attempts('carl')).toEqual([end.attempt]);
      expect(logged.join('\n')).not.toContain(MARKER);
      expect(logged.join('\n')).not.toContain('image_call_above_reservation');
    });

    it.each(KINDS)(
      'AC-3 %s: a missing key sends nothing, costs nothing and keeps the unit',
      async (kind) => {
        const press = await ready(kind);
        // The present routes ask for the key also before they take anything.
        const hook = await interceptTransaction(1, async (real) => {
          const taken = await real();
          setting('GOOGLE_GENAI_API_KEY', '');
          return taken;
        });
        expect((await press()).status).toBeGreaterThanOrEqual(500);
        hook.restore();
        expect(fake.google).not.toHaveBeenCalled();
        expect(await calls()).toMatchObject([{ state: 'cancelled', recorded: 0 }]);
        expect(await money()).toEqual({ reserved: 0, spent: 0 });
        expect([await units(OWNER[kind]), await place()]).toEqual([1, false]);
        if (isPersonal(kind)) expect(await attempts('carl')).toEqual(['not_billed']);
      }
    );

    it.each(KINDS)('AC-3 %s: our own end after 50 seconds is unknown', async (kind) => {
      const press = await ready(kind);
      const end = endOfTime();
      const call = await running(press);
      end();
      expect((await call.answer).status).toBeGreaterThanOrEqual(500);
      expect(fake.google.mock.calls[0][0].config.abortSignal.aborted).toBe(true);
      const [{ reserved }] = await calls();
      expect(await calls()).toMatchObject([{ state: 'unknown', recorded: reserved }]);
      expect(await money()).toEqual({ reserved: 0, spent: reserved });
      // An answer that comes all the same adds what it proves above the record.
      call.finish(picture(usage(70_000)));
      await vi.waitFor(async () => expect((await calls())[0].state).toBe('settled'));
      const [{ recorded }] = await calls();
      expect(recorded).toBeGreaterThan(reserved);
      expect(await money()).toEqual({ reserved: 0, spent: recorded });
      expect(fake.upload).not.toHaveBeenCalled();
      if (isPersonal(kind)) expect(await attempts('carl')).toEqual(['failed']);
    });

    it.each([
      // 65,536 image tokens and 6,304 input tokens are the reservation.
      [usage(65_536, 0, 6_304), RESERVED, false],
      [usage(65_536, 0, 6_305), RESERVED + 2, true],
    ])(
      'AC-3 a paid picture up to and above its reservation is kept',
      async (reported, cost, above) => {
        fake.google.mockImplementationOnce(async () => picture(reported));
        expect((await personalCall('carl')).status).toBe(200);
        expect(await calls()).toMatchObject([{ state: 'settled', recorded: cost }]);
        expect(await h.db.personalEmojiDraft.count({ where: { userId: 'carl' } })).toBe(1);
        expect(logged.includes('image_call_above_reservation')).toBe(above);
      }
    );

    it.each(KINDS)(
      'AC-3 %s: a cost above the limit keeps the picture and refuses the next calls',
      async (kind) => {
        const press = await ready(kind);
        setting('AI_MONTHLY_BUDGET_USD', '2.1');
        fake.google.mockImplementationOnce(async () => picture(usage(70_100)));
        expect((await press()).status).toBe(200);
        expect((await money()).spent).toBeGreaterThan(2_100_000);
        expect(logged).toContain('image_call_above_reservation');
        expect(await personalCall('dora')).toEqual(usedUp('ai_month_used_up'));
        expect(await text()).toEqual({ sent: 0, answer: usedUp('ai_month_used_up') });
        expect(fake.google).toHaveBeenCalledTimes(1);
      }
    );

    it('AC-3 another provider keeps its policy: a 5xx costs the full reservation, a refusal nothing', async () => {
      const { runImageAiCall } = await import('@/lib/image-ai-call');
      for (const [outcome, httpStatus] of [
        ['error', 500],
        ['rejected', 429],
      ] as const) {
        await expect(
          runImageAiCall({ id: 'dora', role: 'USER' }, 'en', async () => {
            recordImageProviderAttempt({
              provider: 'gpt-image',
              model: 'x',
              promptChars: 1,
              outcome,
              httpStatus,
            });
            throw http(httpStatus);
          })
        ).rejects.toMatchObject({ status: httpStatus });
      }
      const [failed, refused] = await calls();
      expect(failed).toMatchObject({ state: 'unknown', recorded: failed.reserved });
      expect(refused).toMatchObject({ state: 'settled', recorded: 0 });
    });

    it('AC-3 gpt-image is refused before anything is taken', async () => {
      setting('AI_PROVIDER', 'gpt-image');
      const before = await h.stateOf();
      expect((await (await ready('emoji/generate'))()).status).toBe(503);
      expect(await h.stateOf()).toEqual(before);
      expect(fake.openai).not.toHaveBeenCalled();
    });

    it('AC-3 no time lowers a record', async () => {
      fake.google.mockRejectedValueOnce(new TypeError('fetch failed'));
      await personalCall('carl');
      await h.db.$executeRaw`UPDATE ai_monthly_budgets SET "updatedAt" = now() - interval '3 days'`;
      expect((await personalCall('dora')).status).toBe(200);
      expect(await money()).toEqual({ reserved: 0, spent: RESERVED + 35_220 });
      expect((await calls())[0]).toMatchObject({ state: 'unknown', recorded: RESERVED });
    });

    it.each([
      [307_200, 200, 'stored'],
      [307_201, 500, 'failed'],
      [0, 500, 'failed'],
    ])('AC-3 a draft of %i bytes', async (size, status, attempt) => {
      expect((await personalCall('carl')).status).toBe(200);
      const first = await h.db.personalEmojiDraft.findFirstOrThrow();
      expect(first.expiresAt.getTime() - first.createdAt.getTime()).toBe(24 * 60 * 60 * 1000);
      expect((await personalCall('carl', { bytes: Buffer.alloc(size, 1) })).status).toBe(status);
      const [draft, ...more] = await h.db.personalEmojiDraft.findMany();
      expect(more).toEqual([]);
      // A failure leaves the previous draft.
      expect(draft.token === first.token).toBe(attempt === 'failed');
      expect(await attempts('carl')).toEqual(['stored', attempt]);
      expect((await calls())[1]).toMatchObject({ state: 'settled', recorded: 35_220 });
    });
  });

  describe('AC-4 «busy» and «used up»', () => {
    const month = '2026-12-01';
    const holdMonth = (reserved: number, spent: number, age: string) => h.db.$executeRaw`
      WITH writer AS MATERIALIZED (SELECT set_config('clickmoji.ai_writer', 'test', true) AS mark)
      INSERT INTO ai_monthly_budgets ("monthStart", "reservedMicroUsd", "spentMicroUsd", "updatedAt")
      SELECT ${month}::timestamp, ${reserved}, ${spent}, now() - ${age}::interval FROM writer WHERE mark <> ''
      ON CONFLICT ("monthStart") DO UPDATE SET "reservedMicroUsd" = EXCLUDED."reservedMicroUsd",
        "spentMicroUsd" = EXCLUDED."spentMicroUsd", "updatedAt" = EXCLUDED."updatedAt"`;
    beforeEach(() => void at('2026-12-26T12:00:00Z'));

    it.each(KINDS)('AC-4 %s: busy while calls are not accepted', async (kind) => {
      const press = await ready(kind);
      await h.db.$executeRaw`UPDATE image_ai_call_place SET "acceptFrom" = NULL`;
      const before = [await h.stateOf(), [...shared]];
      expect(await press()).toEqual(BUSY);
      expect([await h.stateOf(), [...shared]]).toEqual(before);
      expect((await text()).answer).toBe('text');
      expect(fake.google).not.toHaveBeenCalled();
    });

    it.each(KINDS)(
      'AC-4 %s: fresh reservations are busy, old ones and spending are used up',
      async (kind) => {
        const press = await ready(kind);
        const [reserved] = [isPersonal(kind) ? RESERVED : 1_967_000];
        await holdMonth(10_000_000 - 1_000_000, 0, '1 minute 50 seconds');
        expect(await press()).toEqual(BUSY);
        expect((await text()).answer).toBe('text');
        await holdMonth(10_000_000 - 1_000_000, 0, '2 minutes 1 second');
        expect(await press()).toEqual(usedUp('ai_month_used_up'));
        await holdMonth(0, 10_000_000 - reserved + 10_000, '0');
        expect(await press()).toEqual(usedUp('ai_month_used_up'));
        expect(fake.google).not.toHaveBeenCalled();
        await holdMonth(0, 0, '0');
        expect((await press()).status).toBe(200);
      }
    );

    it('AC-4 texts follow the same rule of the month', async () => {
      await holdMonth(10_000_000, 0, '1 minute');
      expect(await text()).toEqual({ sent: 0, answer: BUSY });
      const { runMonthlyBudgetedTextAiCall } = await import('@/lib/text-ai-call');
      const cli = () => runMonthlyBudgetedTextAiCall({ prompt: 'x' }, async () => 'text');
      await expect(cli()).rejects.toMatchObject({ code: 'MONTHLY_BUDGET_BUSY' });
      await holdMonth(10_000_000, 0, '3 minutes');
      expect(await text()).toEqual({ sent: 0, answer: usedUp('ai_month_used_up') });
      await expect(cli()).rejects.toMatchObject({ code: 'MONTHLY_BUDGET_EXHAUSTED' });
    });

    it('AC-4 used up is said also while the place is taken, with the date', async () => {
      expect((await personalCall('carl')).status).toBe(200);
      const first = await running(() => personalCall('dora'));
      setting('PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '1');
      const attemptsOut = await personalCall('carl');
      expect(attemptsOut).toEqual(usedUp('personal_attempts_used_up'));
      expect(attemptsOut.body.error).toContain('January 1');
      setting('PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '');
      setting('PERSONAL_EMOJI_MONTHLY_BUDGET_USD', usd(RESERVED + 35_219));
      expect(await personalCall('carl')).toEqual(usedUp('personal_share_used_up'));
      setting('PERSONAL_EMOJI_MONTHLY_BUDGET_USD', usd(RESERVED + 35_220));
      expect(await personalCall('carl')).toEqual(BUSY);
      setting('AI_MONTHLY_BUDGET_USD', usd(RESERVED + 35_219));
      expect(await personalCall('carl')).toEqual(usedUp('ai_month_used_up'));
      setting('AI_MONTHLY_BUDGET_USD', usd(RESERVED + 35_220));
      expect(await personalCall('carl')).toEqual(BUSY);
      first.finish(picture(usage()));
      await first.answer;
    });

    it('AC-4 three unknown outcomes close the share, and other functions go on', async () => {
      for (let i = 0; i < 3; i += 1) {
        fake.google.mockRejectedValueOnce(new TypeError(MARKER));
        expect((await personalCall('carl', { name: MARKER })).status).toBe(500);
      }
      expect(await money()).toEqual({ reserved: 0, spent: 3 * RESERVED });
      expect(await personalCall('dora', { name: MARKER })).toEqual(
        usedUp('personal_share_used_up')
      );
      expect(logged.filter((line) => line === 'personal_share_used_up')).toHaveLength(1);
      expect((await text()).answer).toBe('text');
      expect((await (await ready('emoji/generate'))()).status).toBe(200);
      expect(logged.join('\n')).not.toContain(MARKER);
    });

    it.each(KINDS)('AC-4 %s: no text of an error of Google or Prisma is in a log', async (kind) => {
      const press = await ready(kind);
      fake.google.mockRejectedValueOnce(http(503));
      await press();
      const again = await ready(kind);
      const broken = await interceptTransaction(1, () =>
        Promise.reject(Object.assign(new Error(MARKER), { code: MARKER, meta: MARKER }))
      );
      expect((await again()).status).toBe(503);
      broken.restore();
      expect(logged.join('\n')).toContain('image_call_not_taken');
      expect(logged.join('\n')).not.toContain(MARKER);
    });
  });

  describe('AC-16 (a) whether calls are accepted', () => {
    it.each(KINDS)(
      'AC-16 (a) %s: closed, opened less and more than 15 minutes ago, no row',
      async (kind) => {
        const press = await ready(kind);
        const set = (moment: string) =>
          h.db.$executeRawUnsafe(`UPDATE image_ai_call_place SET "acceptFrom" = ${moment}`);
        for (const moment of ['NULL', `now() AT TIME ZONE 'UTC' + interval '2 seconds'`]) {
          await set(moment);
          expect(await press()).toEqual(BUSY);
        }
        await h.db.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
          await tx.$executeRaw`DELETE FROM image_ai_call_place`;
        });
        expect(await press()).toMatchObject({ status: 503, body: { error: expect.any(String) } });
        expect(await calls()).toEqual([]);
        expect(fake.google).not.toHaveBeenCalled();
        await acceptPictures(h.db);
        await set(`now() AT TIME ZONE 'UTC'`);
        expect((await press()).status).toBe(200);
      }
    );

    it('AC-16 (a) a place that belongs to another database: unavailable, and not an error', async () => {
      await h.db.$executeRaw`UPDATE image_ai_call_place SET "openedFor" = 'another/database/'`;
      const answer = await personalCall('carl');
      expect(answer.status).toBe(503);
      expect(answer.body.code).toBeUndefined();
      expect(await calls()).toEqual([]);
      expect(logged.join('\n')).not.toContain('image_call_not_taken');
      expect(fake.google).not.toHaveBeenCalled();
    });

    it('AC-16 (a) a closing during a call: it is recorded and the next one is not accepted', async () => {
      const call = await running(() => personalCall('carl'));
      await h.db.$executeRaw`UPDATE image_ai_call_place SET "acceptFrom" = NULL`;
      call.finish(picture(usage()));
      expect((await call.answer).status).toBe(200);
      expect(await calls()).toMatchObject([{ state: 'settled', recorded: 35_220 }]);
      expect(await personalCall('dora')).toEqual(BUSY);
    });
  });
});
