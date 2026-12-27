// @vitest-environment node
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { MonthlyBudgetAccountingError } from '@/lib/ai-budget';
import { prisma } from '@/lib/prisma';
import { openFamilyDatabase, url } from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';
import {
  type Answer,
  ask,
  drawn,
  type Fields,
  google,
  limit,
  photoPress,
  press,
  readLogs,
  save,
  textPress,
} from '@/test/personal-emoji-harness';
import { photoFile } from '@/test/photo-files';
import { acceptPictures, emptyPictureAccount } from '@/test/picture-account';

type Meanwhile = () => Promise<unknown>;
/** Runs once when the next request comes to this step; may give what happens in place of the step. */
const steps = vi.hoisted(() => {
  const next: Record<string, undefined | (() => Promise<void | (() => unknown)>)> = {};
  const through = async (name: string, real: () => unknown) => {
    const meanwhile = next[name];
    next[name] = undefined;
    const instead = await meanwhile?.();
    return instead ? instead() : real();
  };
  return { next, through };
});

type Read = { before?: () => void; after?: () => Promise<unknown> };
/** The next questions about an id, in their order; `count` is the number of all that were asked. */
const reads = vi.hoisted(() => ({ next: [] as Read[], count: 0 }));

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/personal-emoji-harness')).limitMock(original as () => Promise<object>)
);
vi.mock('@google/genai', async () => (await import('@/test/personal-emoji-harness')).googleMock);
vi.mock('@/lib/avatar-photo-image', async (original) => {
  const real = await original<typeof import('@/lib/avatar-photo-image')>();
  return {
    ...real,
    photoForModel: (input: Buffer) => steps.through('photo', () => real.photoForModel(input)),
  };
});
vi.mock('@/lib/services/product-creation', async (original) => {
  const real = await original<typeof import('@/lib/services/product-creation')>();
  type Asked = Parameters<typeof real.decideByName>[0];
  return {
    ...real,
    decideByName: (asked: Asked) => steps.through('search', () => real.decideByName(asked)),
  };
});
vi.mock('@/lib/personal-emoji', async (original) => {
  const real = await original<typeof import('@/lib/personal-emoji')>();
  return {
    ...real,
    outcomeOfPress: async (...asked: Parameters<typeof real.outcomeOfPress>) => {
      reads.count += 1;
      const read = reads.next.shift();
      read?.before?.();
      const outcome = await real.outcomeOfPress(...asked);
      await read?.after?.();
      return outcome;
    },
  };
});
vi.mock('@/lib/image-ai-account', async (original) => {
  const real = await original<typeof import('@/lib/image-ai-account')>();
  type Call = Parameters<typeof real.takeImageCall>[0];
  return {
    ...real,
    takeImageCall: (call: Call) => steps.through('taking', () => real.takeImageCall(call)),
  };
});

const REFUSED = {
  code: 'personal_press_invalid',
  error: 'This press is no longer valid. Press “Create” again.',
};
const MARKER = 'marker-4711';
const coded = (code: string) => Object.assign(new Error(MARKER), { code });
/** Google refuses by its rules, and the attempt is counted. */
const BLOCKED = {
  candidates: [{ finishReason: 'IMAGE_SAFETY' }],
  usageMetadata: { promptTokenCount: 80, thoughtsTokenCount: 90, totalTokenCount: 170 },
};
const database = ownDatabase();

// FR-12 and AC-8 of AGE-2098. A press reads that its id is unknown, and then the first press with this
// id is accepted. Whatever refuses the second one after that, it gets the outcome of the first.
describe.skipIf(!url)('an id accepted after it was read as unknown', { timeout: 30_000 }, () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  let logged: string[];
  let photo: Buffer;

  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
    photo = await photoFile({ width: 300, height: 200 });
  }, 60_000);
  afterAll(() => database.remove({ 'the client': () => h?.db.$disconnect() }));

  const allowed = () => {
    vi.stubEnv('PERSONAL_EMOJI_ENABLED', '1');
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    for (const name of [
      'AI_MONTHLY_BUDGET_USD',
      'AI_DAILY_CALLS_PER_USER',
      'PERSONAL_EMOJI_ATTEMPTS_PER_MONTH',
      'PERSONAL_EMOJI_MONTHLY_BUDGET_USD',
    ]) {
      vi.stubEnv(name, '');
    }
    limit.allowed = true;
  };
  beforeEach(async () => {
    allowed();
    limit.keys = [];
    limit.meanwhile = undefined;
    for (const name of Object.keys(steps.next)) steps.next[name] = undefined;
    Object.assign(reads, { next: [], count: 0 });
    logged = readLogs();
    google.mockReset().mockImplementation(() => drawn());
    await emptyPictureAccount(h.db);
    await h.seedPeople();
    await acceptPictures(h.db);
  }, 30_000);
  afterEach(() => vi.restoreAllMocks());

  const attempts = async () =>
    (await h.db.personalEmojiAttempt.findMany({ orderBy: { createdAt: 'asc' } })).map(
      ({ userId, outcome }) => [userId, outcome]
    );
  const ownProduct = (viewer: string, name: string) =>
    h.db.product.create({
      data: {
        name,
        nameEn: name,
        emoji: '',
        categoryId: 'home',
        isGlobal: false,
        createdById: viewer,
      },
    });
  /** Google answers only when the test says so. */
  function waitingGoogle() {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<unknown>();
    google.mockImplementationOnce(async () => {
      asked.resolve();
      return answer.promise;
    });
    return { asked: asked.promise, answer };
  }
  const atCategory = (step: () => Promise<number>) =>
    vi.spyOn(prisma.category, 'count').mockImplementationOnce(step as never);

  type Exit = {
    what: string;
    form?: 'photo';
    refusal: [status: number, code: string | undefined];
    /** The code in the log of the error that ends the press here. */
    logs?: string;
    /** The next press comes to this exit; `meanwhile` runs right before it. */
    arm: (meanwhile: Meanwhile, viewer: string, name: string) => void;
  };
  const EXITS: Exit[] = [
    {
      // The same bytes can fail later: the decoder has ten seconds, and a busy server may need more.
      what: 'the photo',
      form: 'photo',
      refusal: [422, 'PHOTO_UNREADABLE'],
      arm: (meanwhile) => {
        steps.next.photo = async () => {
          await meanwhile();
          return () => ({ issue: 'PHOTO_UNREADABLE' });
        };
      },
    },
    {
      what: 'the category',
      refusal: [400, 'personal_category_invalid'],
      arm: (meanwhile) => {
        atCategory(async () => {
          await meanwhile();
          return 0;
        });
      },
    },
    {
      what: 'the limit of the hour',
      refusal: [429, undefined],
      arm: (meanwhile) => {
        limit.meanwhile = async () => {
          await meanwhile();
          limit.allowed = false;
        };
      },
    },
    {
      what: 'no key of Google',
      refusal: [503, 'personal_google_unavailable'],
      arm: (meanwhile) => {
        limit.meanwhile = async () => {
          await meanwhile();
          vi.stubEnv('GOOGLE_GENAI_API_KEY', ' ');
        };
      },
    },
    {
      what: 'a failed search',
      refusal: [503, 'PRODUCT_SEARCH_FAILED'],
      arm: (meanwhile) => {
        steps.next.search = async () => {
          await meanwhile();
          return () => Promise.reject(coded('P2024'));
        };
      },
    },
    {
      what: 'an exact card',
      refusal: [409, 'personal_exact_card'],
      arm: (meanwhile, viewer, name) => {
        steps.next.search = async () => {
          await meanwhile();
          await ownProduct(viewer, name);
        };
      },
    },
    {
      what: 'an error before the door',
      refusal: [500, 'personal_request_failed'],
      logs: 'P2024',
      arm: (meanwhile) => {
        atCategory(async () => {
          await meanwhile();
          throw coded('P2024');
        });
      },
    },
    {
      what: 'a refusal of the door',
      refusal: [403, 'ai_off'],
      arm: (meanwhile) => {
        steps.next.taking = async () => {
          await meanwhile();
          vi.stubEnv('AI_DAILY_CALLS_PER_USER', '0');
        };
      },
    },
    {
      what: 'an error of the account without a call of its own',
      logs: 'MONTHLY_BUDGET_RECONCILIATION_FAILED',
      refusal: [503, 'ai_unavailable'],
      arm: (meanwhile) => {
        steps.next.taking = async () => {
          await meanwhile();
          return () => Promise.reject(new MonthlyBudgetAccountingError('reconciliation_db_error'));
        };
      },
    },
    {
      what: 'any other error of the door without a call of its own',
      logs: 'P2024',
      refusal: [503, 'personal_google_unavailable'],
      arm: (meanwhile) => {
        steps.next.taking = async () => {
          await meanwhile();
          return () => Promise.reject(coded('P2024'));
        };
      },
    },
  ];
  const fieldsOf = ({ form }: Exit, more: Fields = {}) =>
    form === 'photo' ? photoPress(photo, { hint: 'jar', ...more }) : textPress(more);

  describe.each(EXITS)('AC-8 FR-12 $what', (exit) => {
    it('AC-8 the first press runs: 202', async () => {
      const fields = fieldsOf(exit);
      const { asked, answer } = waitingGoogle();
      let first: Promise<Answer>;
      exit.arm(
        async () => {
          first = press('anna', fields);
          await asked;
        },
        'anna',
        'Quince jelly'
      );
      const second = await press('anna', fields);
      answer.resolve(await drawn());
      expect((await first!).status).toBe(200);
      expect([second.status, second.body.outcome]).toEqual([202, 'running']);
      expect(google).toHaveBeenCalledTimes(1);
      expect(await attempts()).toEqual([['anna', 'stored']]);
      expect(logged.join('\n')).not.toContain(MARKER);
    });

    it('AC-8 the first press has ended: its outcome', async () => {
      const fields = fieldsOf(exit);
      let first: Answer;
      exit.arm(
        async () => {
          first = await press('anna', fields);
        },
        'anna',
        'Quince jelly'
      );
      const second = await press('anna', fields);
      expect([first!.status, first!.body.picture.state]).toEqual([200, 'draft']);
      expect([second.status, second.body]).toEqual([200, first!.body]);
      expect(google).toHaveBeenCalledTimes(1);
      expect(await h.db.imageAiCall.count()).toBe(1);
    });

    it('AC-8 the first press has failed: failed, and counted', async () => {
      const fields = fieldsOf(exit);
      google.mockResolvedValueOnce(BLOCKED);
      let first: Answer;
      exit.arm(
        async () => {
          first = await press('anna', fields);
        },
        'anna',
        'Quince jelly'
      );
      const second = await press('anna', fields);
      expect([first!.status, first!.body.counted]).toEqual([422, true]);
      expect([second.status, second.body]).toMatchObject([
        200,
        { outcome: 'failed', counted: true },
      ]);
      expect(google).toHaveBeenCalledTimes(1);
    });

    it('AC-8 the id is of another account or of another request: the one refusal', async () => {
      const others: [string, Fields][] = [
        ['boris', {}],
        ['anna', exit.form === 'photo' ? { hint: 'jars' } : { name: 'Medlar paste' }],
      ];
      for (const [viewer, other] of others) {
        allowed();
        const fields = fieldsOf(exit);
        const name = (other.name as string | undefined) ?? 'Quince jelly';
        exit.arm(() => press('anna', fields), viewer, name);
        const answer = await press(viewer, { ...fields, ...other });
        expect([viewer, answer.status, answer.body]).toEqual([viewer, 409, REFUSED]);
      }
      expect(google).toHaveBeenCalledTimes(2);
      expect(await attempts()).toEqual([
        ['anna', 'stored'],
        ['anna', 'stored'],
      ]);
    });

    it('AC-8 nobody has the id: the refusal itself, unpaid', async () => {
      exit.arm(async () => {}, 'anna', 'Quince jelly');
      const { status, body } = await press('anna', fieldsOf(exit));
      expect([status, body.code]).toEqual(exit.refusal);
      expect(google).not.toHaveBeenCalled();
      expect(await h.db.imageAiCall.count()).toBe(0);
      expect(await attempts()).toEqual([]);
    });

    it('AC-8 accepted after the last question: the refusal, and the same id again gives the outcome', async () => {
      const fields = fieldsOf(exit);
      const { asked, answer } = waitingGoogle();
      let first: Promise<Answer>;
      let count = 0;
      exit.arm(async () => {}, 'anna', 'Quince jelly');
      const accepted = async () => {
        // What refused the second press does not refuse the first.
        allowed();
        await h.db.product.deleteMany({ where: { isGlobal: false } });
        first = press('anna', fields);
        await asked;
        count = reads.count;
      };
      reads.next = [{}, { after: accepted }];
      const second = await press('anna', fields);
      expect([second.status, second.body.code]).toEqual(exit.refusal);
      expect(second.body).not.toHaveProperty('counted');
      // The first press still waits for Google, so any question after `count` is of the second one.
      expect(reads.count).toBe(count);

      const again = await press('anna', fields);
      expect([again.status, again.body.outcome]).toEqual([202, 'running']);
      answer.resolve(await drawn());
      const made = await first!;
      expect(made.status).toBe(200);
      expect((await press('anna', fields)).body).toEqual(made.body);
      expect(google).toHaveBeenCalledTimes(1);
      expect(await attempts()).toEqual([['anna', 'stored']]);
    });

    it('AC-8 the id cannot be read again: 500, because nobody knows whether it was accepted', async () => {
      exit.arm(async () => {}, 'anna', 'Quince jelly');
      const fail = () => {
        throw coded('P1001');
      };
      reads.next = [{}, { before: fail }];
      const { status, body } = await press('anna', fieldsOf(exit));
      expect([status, body.code]).toEqual([500, 'personal_request_failed']);
      expect(google).not.toHaveBeenCalled();
      expect(await h.db.imageAiCall.count()).toBe(0);
      const log = logged.join('\n');
      for (const code of ['P1001', ...(exit.logs ? [exit.logs] : [])]) expect(log).toContain(code);
      expect(log).not.toContain(MARKER);
    });
  });

  it('AC-8 the id cannot be read at first: 500, and nothing else is done', async () => {
    const fail = () => {
      throw coded('P1001');
    };
    reads.next = [{ before: fail }];
    const { status, body } = await press('anna', textPress());
    expect([status, body.code]).toEqual([500, 'personal_request_failed']);
    expect([reads.count, limit.keys]).toEqual([1, []]);
    expect(google).not.toHaveBeenCalled();
    expect(logged.join('\n')).not.toContain(MARKER);
  });

  it('AC-8 the first press is saved, and the search finds its product: saved, not a card', async () => {
    const fields = textPress();
    let saved: Answer;
    steps.next.search = async () => {
      const { token } = (await press('anna', fields)).body.picture.draft;
      saved = await save('anna', { token, name: 'Quince jelly', categoryId: 'home' });
    };
    const second = await press('anna', fields);
    const { id, imageUrl } = saved!.body.product;
    expect([second.status, second.body]).toMatchObject([
      200,
      { outcome: 'stored', picture: { state: 'saved', productId: id, imageUrl } },
    ]);
    // Another press for the same name still gets the card.
    const other = await press('anna', textPress());
    expect([other.status, other.body.code, other.body.cards]).toMatchObject([
      409,
      'personal_exact_card',
      [{ id }],
    ]);
    expect(google).toHaveBeenCalledTimes(1);
  });

  type Work = (tx: unknown) => Promise<unknown>;
  type Step = (real: (wrap?: (work: Work) => Work) => Promise<unknown>) => Promise<unknown>;
  /** The next transactions of the application, from the taking on. */
  const transactions = (...queue: Step[]) => {
    steps.next.taking = async () => {
      // `prisma` is a proxy; this is the client behind it.
      const { prisma: client } = globalThis as unknown as {
        prisma: { $transaction: (...args: unknown[]) => unknown };
      };
      const real = client.$transaction;
      onTestFinished(() => {
        client.$transaction = real;
      });
      client.$transaction = (work: unknown, ...rest: unknown[]) => {
        const run = (wrap: (work: Work) => Work = (same) => same) =>
          real.call(client, wrap(work as Work), ...rest) as Promise<unknown>;
        const step = queue.shift();
        return step ? step(run) : run();
      };
    };
  };
  const lost = () => new Error(MARKER);
  const answerLost: Step = async (real) => {
    await real();
    throw lost();
  };
  const refused: Step = async () => {
    throw lost();
  };

  describe('AC-8 an error of its own call', () => {
    it.each<[string, () => unknown, number, string, boolean]>([
      ['refused by the rules', async () => BLOCKED, 422, 'personal_refused_by_rules', true],
      [
        'without a picture',
        async () => ({
          ...BLOCKED,
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'no' }] } }],
        }),
        502,
        'personal_no_picture',
        true,
      ],
      [
        'over the quota of Google',
        () => Promise.reject(Object.assign(new Error(MARKER), { status: 429 })),
        503,
        'personal_google_unavailable',
        false,
      ],
    ])(
      'AC-8 %s: its code, and whether it was counted',
      async (_, answer, status, code, counted) => {
        google.mockImplementationOnce(answer);
        const refused = await press('anna', textPress());
        expect([refused.status, refused.body]).toMatchObject([status, { code, counted }]);
        expect(google).toHaveBeenCalledTimes(1);
        expect(logged.join('\n')).not.toContain(MARKER);
      }
    );

    it('AC-8 its cost cannot be written: unavailable, and nothing about counting', async () => {
      transactions((real) => real(), refused, refused);
      const { status, body } = await press('anna', textPress());
      expect([status, body.code]).toEqual([503, 'ai_unavailable']);
      expect(body).not.toHaveProperty('counted');
      expect(google).toHaveBeenCalledTimes(1);
      expect(logged.join('\n')).not.toContain(MARKER);
    });
  });

  // The only way to an attempt of its own without `beforeOperation`: the taking was committed, and the
  // database lost its answer.
  describe('AC-8 the taking is in doubt', () => {
    it('AC-8 the call is taken back: the press has failed and is not counted', async () => {
      const fields = textPress();
      transactions(answerLost);
      const { status, body } = await press('anna', fields);
      expect([status, body]).toMatchObject([200, { outcome: 'failed', counted: false }]);
      expect((await ask('anna', fields)).body).toEqual(body);
      expect(google).not.toHaveBeenCalled();
      expect(await attempts()).toEqual([['anna', 'not_billed']]);
    });

    it('AC-8 it cannot be taken back: running until its place expires, then failed and counted', async () => {
      const fields = textPress();
      transactions(answerLost, refused, refused);
      // Nothing was sent. It is recorded like the call of a dead function: in full, after two minutes.
      for (const send of [press, ask]) {
        const { status, body } = await send('anna', fields);
        expect([status, body.outcome]).toEqual([202, 'running']);
      }
      expect(await attempts()).toEqual([['anna', 'running']]);
      await h.db.$executeRaw`
        UPDATE image_ai_call_place SET "expiresAt" = now() AT TIME ZONE 'UTC' - interval '1 second'`;
      expect((await press('anna', fields)).body).toMatchObject({
        outcome: 'failed',
        counted: true,
      });
      expect(google).not.toHaveBeenCalled();
      expect(logged.join('\n')).not.toContain(MARKER);
    });

    it('AC-8 it was not committed, and another press has got the id: that one runs', async () => {
      const fields = textPress();
      const { asked, answer } = waitingGoogle();
      let first: Promise<Answer>;
      transactions(
        (real) =>
          real((work) => async (tx) => {
            await work(tx);
            throw lost();
          }),
        refused,
        async () => {
          first = press('anna', fields);
          await asked;
          throw lost();
        }
      );
      const second = await press('anna', fields);
      answer.resolve(await drawn());
      expect((await first!).status).toBe(200);
      expect([second.status, second.body.outcome]).toEqual([202, 'running']);
      expect(google).toHaveBeenCalledTimes(1);
      expect(await attempts()).toEqual([['anna', 'stored']]);
    });
  });
});
