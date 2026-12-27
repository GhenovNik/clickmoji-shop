// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  as,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
  url,
} from '@/test/family-harness';
import { acceptPictures, emptyPictureAccount } from '@/test/picture-account';

// AGE-2097, KB#3589 N1: the real steps of a picture between the answer of the AI and the answer to
// the person, with a storage that is a fake. The normalization and the upload are both waits, and
// the right to the picture may end in either.
const fake = vi.hoisted(() => ({
  normalized: async (): Promise<unknown> => undefined,
  stored: async (): Promise<unknown> => undefined,
  uploads: 0,
}));
const PICTURE = 'https://3kv5vvupx6.ufs.sh/f/family-jam.webp';
vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);
vi.mock('@/lib/services/emoji-image-adapters', () => ({
  generateWithGoogleImage: async () => ({ imageBuffer: Buffer.from('x'), model: 'fake' }),
  generateWithOpenAI: async () => {
    throw new Error('not used here');
  },
}));
vi.mock('@/lib/services/emoji-image-normalize', () => ({
  NORMALIZED_EMOJI_MIME: 'image/webp',
  normalizeEmojiImage: async (input: Buffer) => {
    await fake.normalized();
    return input;
  },
}));
vi.mock('uploadthing/server', () => ({
  UTApi: class {
    async uploadFiles() {
      fake.uploads += 1;
      await fake.stored();
      return { data: { ufsUrl: PICTURE } };
    }
  },
}));

describe.skipIf(!url)('the upload of a family picture', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  let store: Map<string, string>;
  let family: string;
  let supper: string;
  const anna = familyApi('anna');
  const boris = familyApi('boris');

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'http://redis.invalid');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'x');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await h?.db.$disconnect();
  });
  beforeEach(async () => {
    store = new Map();
    fake.normalized = fake.stored = async () => undefined;
    fake.uploads = 0;
    vi.stubGlobal('fetch', async (address: string, init: { body: string }) => {
      if (address !== 'http://redis.invalid') throw new Error(`unexpected request ${address}`);
      const [command, key, value] = JSON.parse(init.body) as string[];
      if (command === 'SET') store.set(key, value);
      if (command === 'DEL') store.delete(key);
      if (command === 'MGET') return Response.json({ result: [store.get(key) ?? null] });
      return Response.json({ result: command === 'GET' ? (store.get(key) ?? null) : 'OK' });
    });
    await h.seedPeople();
    await h.db.$executeRaw`TRUNCATE TABLE family_removals`;
    await emptyPictureAccount(h.db);
    await acceptPictures(h.db);
    family = await makeFamily('anna', 'boris');
    supper = await makeList('anna', 'Ужин', ['apple']);
  });

  const jam = { nameRu: 'Варенье', nameEn: 'Jam', categoryId: 'home' };
  const made = async () => {
    const { status, body } = await boris.createProduct(supper, {
      productName: jam.nameRu,
      draft: jam,
      confirmation: { name: jam.nameRu, rejected: [], draft: jam },
    });
    expect(status).toBe(200);
    return { scope: body.emojiOffer.scope as string, productId: body.product.id as string };
  };
  const leave = async () => {
    const { consent } = (await boris.leave()).body;
    expect((await boris.leave(consent)).status).toBe(200);
  };
  const remove = async () => {
    const { consent } = (await anna.remove('boris')).body;
    expect((await anna.remove('boris', consent)).status).toBe(200);
  };
  const attempt = (productId: string) => store.get(`pending-emoji:attempt:${productId}`);

  const ends: [string, (productId: string) => Promise<unknown>][] = [
    ['the creator leaves', leave],
    ['the creator is removed', remove],
    ['the product is deleted', (id) => anna.deleteProduct(id)],
    [
      'the product has got a picture',
      (id) =>
        h.db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${family}, true)`;
          await tx.product.update({
            where: { id },
            data: { emojiPending: false, imageUrl: 'https://utfs.io/f/other.webp' },
          });
        }),
    ],
  ];

  it.each(ends)('does not begin when %s during the normalization', async (_name, change) => {
    const step = await made();
    fake.normalized = () => change(step.productId);
    const { status, body } = await boris.picture('POST', step);
    expect([status, body.imageUrl, fake.uploads]).toEqual([404, undefined, 0]);
    expect(attempt(step.productId)).toBe('claimed');
  });

  it.each(ends)('leaves no preview when %s during it', async (_name, change) => {
    const step = await made();
    fake.stored = () => change(step.productId);
    const { status, body } = await boris.picture('POST', step);
    expect([status, body.imageUrl, fake.uploads]).toEqual([404, undefined, 1]);
    expect(attempt(step.productId)).toBe('claimed');
  });

  it('goes through when nothing changes', async () => {
    const step = await made();
    expect(await boris.picture('POST', step)).toEqual({ status: 200, body: { imageUrl: PICTURE } });
    expect(attempt(step.productId)).toBe(PICTURE);
  });

  it('of a private product asks no question more than before', async () => {
    await h.db.product.create({
      data: {
        id: 'own',
        ...{ name: 'Своё', nameEn: 'Own' },
        emoji: '',
        categoryId: 'home',
        isGlobal: false,
        createdById: 'boris',
        emojiPending: true,
      },
    });
    const scope = 'a'.repeat(36);
    store.set(`pending-emoji:scope:${scope}`, JSON.stringify({ userId: 'boris', ids: ['own'] }));
    // As before, only the write of the picture decides: a product that is gone is still answered.
    fake.normalized = () => h.db.product.delete({ where: { id: 'own' } });
    const { POST } = await import('@/app/api/admin/products/pending-emoji/route');
    const answer = await as('boris', () => POST(request('POST', { scope, productId: 'own' })));
    expect([answer.status, fake.uploads]).toEqual([200, 1]);
  });
});
