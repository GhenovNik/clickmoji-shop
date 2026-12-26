import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { vi } from 'vitest';
import { TINY_PNG_BASE64 } from '@/test/emoji-image-fixtures';
import { as, authMock, makeFamily, makeList, rateLimitMock } from '@/test/family-harness';
import {
  earlierSite,
  googleServer,
  type Database,
  type PaidAiServer,
  run,
  separateClients,
  type SiteRole,
  withClient,
} from '@/test/paid-ai-server';

// The present site and the earlier one side by side (AC-16 of AGE-2098): their real routes and doors on
// real databases. Google, the store of files, Redis and the cookie of a person are fakes in both.
export type Version = 'present' | 'earlier';
const PRODUCT = [{ nameRu: 'Киви', nameEn: 'Kiwi', categoryName: 'Fruit', emoji: '' }];
const PICTURE_USAGE = {
  promptTokenCount: 80,
  candidatesTokenCount: 1_120,
  totalTokenCount: 1_200,
};

export const PICTURES = ['emoji/generate', 'pending-emoji', 'family picture'] as const;
export const TEXTS = ['bulk import', 'a text of a person', 'a text of a visitor'] as const;
export type Press = (typeof PICTURES)[number] | (typeof TEXTS)[number] | 'a picture of a visitor';
export type Answer = { status: number; code?: string };

export async function openSites(server: PaidAiServer) {
  const earlier = await earlierSite();
  const google = await googleServer(JSON.stringify(PRODUCT));
  const folder = mkdtempSync(join(tmpdir(), 'clickmoji-cli-'));
  mkdirSync(join(folder, 'scripts'));
  writeFileSync(join(folder, 'scripts/products-input.json'), '["kiwi"]');
  writeFileSync(
    join(folder, 'clock.cjs'),
    `const Real = Date, shift = Number(process.env.CLOCK_SHIFT_MS);
     globalThis.Date = class extends Real {
       constructor(...args) { args.length ? super(...args) : super(Real.now() + shift); }
       static now() { return Real.now() + shift; }
     };`
  );
  const root = { present: join(process.cwd(), 'src'), earlier: join(earlier.site, 'src') };
  const load = (version: Version, path: string) =>
    import(/* @vite-ignore */ join(root[version], path));

  /** How often a provider was asked, by the sites of this process. */
  const asked = vi.fn(async (_model: string): Promise<void> => {});
  vi.doMock('@google/genai', () => ({
    GoogleGenAI: class {
      models = {
        generateContent: async ({ model }: { model: string }) => {
          await asked(model);
          if (!/image|banana/.test(model)) {
            return {
              text: JSON.stringify(PRODUCT),
              candidates: [{ finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 9, totalTokenCount: 18 },
            };
          }
          const inlineData = { mimeType: 'image/png', data: TINY_PNG_BASE64 };
          return {
            candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData }] } }],
            usageMetadata: PICTURE_USAGE,
          };
        },
      };
    },
  }));
  for (const path of Object.values(root)) {
    vi.doMock(join(path, 'lib/auth.ts'), () => authMock);
    vi.doMock(join(path, 'lib/auth-security.ts'), (original) =>
      rateLimitMock(original as () => Promise<object>)
    );
    vi.doMock(join(path, 'lib/services/emoji-assets.ts'), async (original) => ({
      ...((await original()) as object),
      uploadEmojiImage: async () => ({ imageUrl: 'https://utfs.io/f/picture.webp' }),
    }));
  }
  const restoreClients = separateClients();
  const settings: Record<string, string> = {
    GOOGLE_GENAI_API_KEY: 'synthetic-key',
    UPSTASH_REDIS_REST_URL: 'http://redis.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'x',
    ADMIN_OWNER_ID: 'admin',
    FAMILY_LISTS_ENABLED: '1',
  };
  for (const name of [
    ...['AI_PROVIDER', 'AI_MONTHLY_BUDGET_USD', 'AI_DAILY_CALLS_PER_USER', 'RESEND_API_KEY'],
    ...['AI_DAILY_CALLS_PER_ADMIN', 'GOOGLE_IMAGE_MODEL', 'IMAGEN_MODEL', 'GOOGLE_TEXT_MODEL'],
    ...['GOOGLE_TEXT_MODEL_FALLBACK', 'PERSONAL_EMOJI_ATTEMPTS_PER_MONTH'],
    'PERSONAL_EMOJI_MONTHLY_BUDGET_USD',
  ]) {
    settings[name] = '';
  }
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
  const store = new Map<string, string>();
  vi.stubGlobal('fetch', async (address: string, init: { body: string }) => {
    if (String(address) !== 'http://redis.invalid') throw new Error('an unexpected request');
    const [command, key, value, ...rest] = JSON.parse(init.body) as string[];
    let result: unknown = null;
    if (command === 'MGET') result = [store.get(key) ?? null];
    if (command === 'GET') result = store.get(key) ?? null;
    if (command === 'DEL') result = Number(store.delete(key));
    if (command === 'SET') {
      const taken = store.has(key);
      if (!((rest.includes('NX') && taken) || (rest.includes('XX') && !taken))) {
        store.set(key, value);
        result = 'OK';
      }
    }
    return Response.json({ result });
  });
  const own: { client?: { $disconnect(): Promise<void> } }[] = [];

  /** The site of this version on this database, with a connection of its own. */
  async function site(version: Version, database: Database, role: SiteRole = 'owner') {
    const holder: (typeof own)[number] = {};
    own.push(holder);
    const inSite = <T>(work: () => Promise<T>) => withClient(holder, work);
    vi.stubEnv('DATABASE_URL', server.urlOf(database, role));
    // The client is made with this address now and connects with its first query.
    const { prisma } = (await load(version, 'lib/prisma.ts')) as { prisma: PrismaClient };
    await inSite(async () => prisma.user);

    const answerOf = async (response: Response): Promise<Answer> => ({
      status: response.status,
      code: (await response.json()).code,
    });
    const post = (body: object, host = 'clickmoji-shop.vercel.app') =>
      new Request(`https://${host}/api`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', host },
        body: JSON.stringify(body),
      });
    const door = async (kind: 'text' | 'picture', user: object) => {
      const { recordTextProviderAttempt } = await load(version, 'lib/ai-pricing.ts');
      const result =
        kind === 'text'
          ? await (
              await load(version, 'lib/text-ai-call.ts')
            ).runTextAiCall(
              user,
              'en',
              async () => {
                await asked('text');
                recordTextProviderAttempt({
                  model: 'gemini-helium',
                  promptChars: 5,
                  outcome: 'ok',
                  usageMetadata: {
                    promptTokenCount: 9,
                    candidatesTokenCount: 9,
                    totalTokenCount: 18,
                  },
                });
                return 'text';
              },
              { prompt: 'kiwi' }
            )
          : await (
              await load(version, 'lib/image-ai-call.ts')
            ).runImageAiCall(user, 'en', async () =>
              (await load(version, 'lib/services/emoji-assets.ts')).generateEmojiImage({
                productName: 'kiwi',
              })
            );
      return result instanceof Response ? answerOf(result) : { status: 200 };
    };

    /** Everything that a press needs is there; the returned function is the press. */
    async function ready(press: Press): Promise<(host?: string) => Promise<Answer>> {
      const route = (user: string, path: string, body: object, context?: object) => {
        return (host?: string) =>
          inSite(() =>
            as(user, async () => {
              const { POST } = await load(version, path);
              return answerOf(await POST(post(body, host), context));
            })
          );
      };
      if (press === 'emoji/generate') {
        return route('admin', 'app/api/emoji/generate/route.ts', { productName: 'kiwi' });
      }
      if (press === 'bulk import') {
        return route('admin', 'app/api/products/bulk-import/route.ts', { productNames: ['kiwi'] });
      }
      if (press === 'a text of a person') {
        return () => inSite(() => door('text', { id: 'dora', role: 'USER' }));
      }
      if (press === 'a text of a visitor') {
        return () => inSite(() => door('text', { id: 'guest', role: 'USER', isGuest: true }));
      }
      if (press === 'a picture of a visitor') {
        return () => inSite(() => door('picture', { id: 'guest', role: 'USER', isGuest: true }));
      }
      const id = `pending-${randomUUID()}`;
      const family = press === 'family picture';
      const creator = family ? 'boris' : 'anna';
      const offer = await inSite(async () => {
        const [membership] = family
          ? await prisma.familyMember.findMany({ where: { userId: creator } })
          : [];
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`
            SELECT set_config('clickmoji.family_product_write', ${membership?.familyId ?? ''}, true)`;
          await tx.product.create({
            data: {
              ...{ id, name: id, nameEn: id, emoji: '', categoryId: 'home', isGlobal: false },
              ...{
                createdById: family ? null : creator,
                emojiPending: true,
                familyId: membership?.familyId,
              },
            },
          });
        });
        const { offerPendingEmoji } = await load(version, 'lib/services/pending-emoji.ts');
        if (!membership) return offerPendingEmoji(creator, [id]);
        const { membershipKey } = await load(version, 'lib/family/access.ts');
        return offerPendingEmoji(
          creator,
          [id],
          undefined,
          membershipKey(membership.familyId, membership.joinedAt)
        );
      });
      return route(
        creator,
        family
          ? 'app/api/family/products/picture/route.ts'
          : 'app/api/admin/products/pending-emoji/route.ts',
        { scope: offer.scope, productId: id }
      );
    }
    const press = async (kind: Press, host?: string) => (await ready(kind))(host);
    /** Products and lists: the rest of the shop. */
    const shopWorks = () =>
      inSite(() =>
        as('anna', async () => {
          const products = await (
            await load(version, 'app/api/products/route.ts')
          ).GET(new Request('https://clickmoji-shop.vercel.app/api/products'));
          const lists = await (
            await load(version, 'app/api/lists/route.ts')
          ).GET(new Request('https://clickmoji-shop.vercel.app/api/lists'));
          return [products.status, lists.status];
        })
      );
    return { ready, press, shopWorks };
  }

  /** `scripts/db-products.ts import` of this version, as a program. Google is a server of this test. */
  async function importProducts(
    version: Version,
    database: Database,
    { role = 'owner', shiftMs = 0 }: { role?: SiteRole; shiftMs?: number } = {}
  ) {
    const before = google.asked();
    const base = version === 'present' ? process.cwd() : earlier.program;
    const result = await run(
      process.execPath,
      [
        ...['--require', join(folder, 'clock.cjs')],
        join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
        ...['--tsconfig', join(base, 'tsconfig.json')],
        join(base, 'scripts/db-products.ts'),
        'import',
      ],
      {
        cwd: folder,
        env: {
          ...{ PATH: process.env.PATH, HOME: folder, NODE_ENV: 'test' },
          ...{ DATABASE_URL: server.urlOf(database, role), GOOGLE_GENAI_API_KEY: 'synthetic-key' },
          GOOGLE_GEMINI_BASE_URL: google.url,
          CLOCK_SHIFT_MS: String(shiftMs),
          NODE_OPTIONS: `--require ${join(folder, 'clock.cjs')}`,
        },
      }
    );
    return { ...result, sent: google.asked() - before };
  }

  /** People, a catalogue, a family of anna and boris, a list. The month has no call yet. */
  async function seed(database: Database) {
    vi.stubEnv('DATABASE_URL', server.urlOf(database));
    const { openFamilyDatabase } = await import('@/test/family-harness');
    const db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: server.urlOf(database) }),
    });
    const harness = openFamilyDatabase(server.urlOf(database));
    // The harness switches the shared store off.
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    const holder: (typeof own)[number] = {};
    await withClient(holder, async () => {
      await harness.seedPeople();
      await db.user.create({
        data: { id: 'guest', email: 'guest@example.test', isGuest: true },
      });
      await makeFamily('anna', 'boris');
      await makeList('anna', 'Ужин', ['apple']);
    });
    // Nobody may be connected to a database that is copied.
    await Promise.all([db, harness.db, holder.client].map((client) => client?.$disconnect()));
  }

  async function close() {
    const ends = await Promise.allSettled(own.map(({ client }) => client?.$disconnect()));
    restoreClients();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    earlier.remove();
    rmSync(folder, { recursive: true });
    await google.close();
    const failed = ends.find((end) => end.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return { site, seed, asked, importProducts, close };
}
