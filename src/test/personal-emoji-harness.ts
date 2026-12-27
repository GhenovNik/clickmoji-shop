import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { vi } from 'vitest';
import { as, type openFamilyDatabase } from '@/test/family-harness';

// Support for the database tests of personal pictures (AGE-2098). Google is a fake everywhere: a test
// file mocks `@google/genai` with `googleMock` and the limits with `limitMock`.

export const google = vi.fn();
export const googleMock = {
  GoogleGenAI: class {
    models = { generateContent: google };
  },
};
/** What was asked of the hourly limit, and what it answers. */
export const limit = {
  keys: [] as string[],
  allowed: true,
  /** Runs once, before the next answer. */
  meanwhile: undefined as (() => Promise<void>) | undefined,
};
export const limitMock = async (original: () => Promise<object>) => ({
  ...(await original()),
  checkRateLimit: async ({ key }: { key: string }) => {
    limit.keys.push(key);
    const { meanwhile } = limit;
    limit.meanwhile = undefined;
    await meanwhile?.();
    return { allowed: limit.allowed, resetAt: Date.now() + 60_000 };
  },
});

export const usage = { promptTokenCount: 80, candidatesTokenCount: 1_120, totalTokenCount: 1_200 };
/** An answer of Google with a red circle on white, so that something is left after the background. */
export async function drawn(colour = '#c03030') {
  const png = await sharp(
    Buffer.from(
      `<svg width="256" height="256"><rect width="256" height="256" fill="#fff"/><circle cx="128" cy="128" r="90" fill="${colour}"/></svg>`
    )
  )
    .removeAlpha()
    .png()
    .toBuffer();
  const inlineData = { mimeType: 'image/png', data: png.toString('base64') };
  return {
    candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData }] } }],
    usageMetadata: usage,
  };
}

export type Fields = Record<string, string | Buffer | undefined>;
export const textPress = (more: Fields = {}): Fields => ({
  id: randomUUID(),
  form: 'text',
  categoryId: 'home',
  name: 'Quince jelly',
  ...more,
});
export const photoPress = (photo: Buffer, more: Fields = {}): Fields => ({
  id: randomUUID(),
  form: 'photo',
  categoryId: 'home',
  photo,
  ...more,
});

export type Viewer = string | null;
export type Answer = {
  status: number;
  headers: Record<string, string>;
  text: string;
  // `any`: each test reads the fields of the route it calls.
  body: any;
};
type Handler = (request: Request, context: unknown) => Promise<Response>;
const ROUTES = import.meta.glob<Record<string, Handler>>('/src/app/api/**/route.ts');

type CallOptions = {
  params?: Record<string, string>;
  body?: unknown;
  query?: string;
  locale?: string;
};
/** One request through the real route: `null` is a visitor and `guest` a guest session. */
export async function call(
  viewer: Viewer,
  route: string,
  { params = {}, body, query = '', locale = 'en' }: CallOptions = {}
): Promise<Answer> {
  const [file, method] = route.split(' ');
  const handler = (await ROUTES[`/src/app/api/${file}/route.ts`]())[method];
  const isForm = body instanceof FormData;
  const run = () =>
    handler(
      new Request(`http://localhost/api/${file}?${query}`, {
        method,
        headers: {
          'accept-language': locale,
          ...(!isForm && { 'content-type': 'application/json' }),
        },
        ...(body !== undefined && { body: isForm ? body : JSON.stringify(body) }),
      }),
      { params: Promise.resolve(params) }
    );
  const response = await (viewer === null ? run() : as(viewer, run, viewer === 'guest'));
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A picture, or nothing.
  }
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    text,
    body: parsed,
  };
}

export function formOf(fields: Fields): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (typeof value === 'string') form.append(name, value);
    else form.append(name, new Blob([new Uint8Array(value)], { type: 'image/jpeg' }), 'photo.jpg');
  }
  return form;
}
export const press = (viewer: Viewer, fields: Fields, locale?: string) =>
  call(viewer, 'personal-emoji POST', { body: formOf(fields), locale });
export const ask = (viewer: Viewer, fields: Fields, locale?: string) =>
  call(viewer, 'personal-emoji/outcome POST', { body: formOf(fields), locale });
export const save = (viewer: Viewer, body: object, locale?: string) =>
  call(viewer, 'personal-emoji/save POST', { body, locale });
export const pictureFor = (viewer: Viewer, token: string) =>
  call(viewer, 'personal-emoji/[token] GET', { params: { token } });

/** A new draft of this person; returns its token. */
export async function makeDraft(viewer: string, name = 'Quince jelly', locale?: string) {
  const { status, text, body } = await press(viewer, textPress({ name }), locale);
  if (status !== 200) throw new Error(text);
  return body.picture.draft.token as string;
}
/** A saved product of this person; returns it with its token. */
export async function makeProduct(viewer: string, name = 'Quince jelly', locale?: string) {
  const token = await makeDraft(viewer, name, locale);
  const { status, text, body } = await save(viewer, { token, name, categoryId: 'home' }, locale);
  if (status !== 200) throw new Error(text);
  return { token, id: body.product.id as string, imageUrl: body.product.imageUrl as string };
}

type Db = ReturnType<typeof openFamilyDatabase>['db'];
/** The count of products whose picture is not there, by the very SQL that every backup runs. */
export async function brokenPictures(db: Db): Promise<number> {
  const report = readFileSync('scripts/backup/container/picture-report.sql', 'utf8');
  const [query] = report.match(/SELECT count\(\*\) FROM public\.products p[^]*?"createdById"\)/)!;
  const [{ count }] = await db.$queryRawUnsafe<{ count: bigint }[]>(query);
  return Number(count);
}

/** Collects every line of the console. */
export function readLogs() {
  const lines: string[] = [];
  for (const level of ['error', 'warn', 'log', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...parts) => {
      lines.push(
        parts
          .map((part) => (part instanceof Error ? String(part.stack) : JSON.stringify(part)))
          .join(' ')
      );
    });
  }
  return lines;
}
