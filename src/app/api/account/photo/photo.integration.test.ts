// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  animatedPng,
  animatedWebp,
  photoFile,
  photoWithLocation,
  rotatedPhoto,
  svgFile,
} from '@/test/photo-files';

// AGE-2111 on PostgreSQL: the own photo with the real routes, guard, session token and table.
// Replaced are the cookie store of Next.js and the rate limit.
const url = process.env.INTEGRATION_DATABASE_URL;
const SECRET = 'fixture-photo-secret';
const SESSION_COOKIE = 'next-auth.session-token';
const PASSWORD = 'password1';

const jar = vi.hoisted(() => new Map<string, string>());
const request = vi.hoisted(() => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
  }),
  headers: async () => new Headers({ host: 'localhost' }),
}));
vi.mock('next/headers', () => request);
// next-auth loads the same module with require(), which vi.mock does not reach.
const nextHeaders = createRequire(import.meta.url)('next/headers') as typeof request;
const original = { ...nextHeaders };
const replaceForNextAuth = (functions: object) =>
  Object.entries(functions).forEach(([name, value]) =>
    Object.defineProperty(nextHeaders, name, { value, configurable: true, writable: true })
  );
vi.mock('@/lib/auth-security', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-security')>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: 0 }),
}));

describe.skipIf(!url)('the own photo on PostgreSQL', () => {
  const run = randomUUID();
  let db: PrismaClient;
  // Another connection, which holds locks while the application waits for them.
  let other: PrismaClient;
  let photo: typeof import('./route');
  let photoByToken: typeof import('./[token]/route');
  let account: typeof import('../route');
  let users: typeof import('@/app/api/users/route');
  let userById: typeof import('@/app/api/users/[userId]/route');
  let exported: typeof import('../export/route');
  let options: typeof import('@/lib/auth').authOptions;
  let store: typeof import('@/lib/avatar-photo');
  let accounts: typeof import('@/lib/account');
  let hash: string;

  const created: string[] = [];
  const add = async (data: object = {}) => {
    const user = await db.user.create({
      data: {
        email: `${randomUUID()}-${run}@example.test`,
        name: 'Old',
        image: '/avatars/apple.webp',
        password: hash,
        ...data,
      },
    });
    created.push(user.id);
    return user;
  };
  async function hold(user: { id: string; email: string; role?: string; isGuest?: boolean }) {
    const { id, email, role = 'USER', isGuest = false } = user;
    const { encode } = await import('next-auth/jwt');
    const sessionIssuedAt = Math.floor(Date.now() / 1000) + 1;
    const token = { id, email, sub: id, role, isGuest, sessionIssuedAt };
    jar.set(SESSION_COOKIE, await encode({ token, secret: SECRET, maxAge: 600 }));
  }
  const upload = (body: Buffer | string, query = '') =>
    photo.PUT(
      new Request(`http://localhost/api/account/photo${query}`, {
        method: 'PUT',
        body: new Uint8Array(Buffer.from(body as Buffer)),
      })
    );
  const patch = (body: object) =>
    account.PATCH(
      new Request('http://localhost/api/account', { method: 'PATCH', body: JSON.stringify(body) })
    );
  const read = (path: string) =>
    photoByToken.GET(new Request(`http://localhost${path}`), {
      params: Promise.resolve({ token: path.split('/').at(-1)! }),
    });
  /** The user and the photo as they are stored, with the times of the last change. */
  const state = async (id: string) => ({
    user: await db.user.findUnique({ where: { id } }),
    photo: await db.userAvatarPhoto.findUnique({ where: { userId: id } }),
  });
  async function addWithPhoto(colour: string, data: object = {}) {
    const user = await add(data);
    await hold(user);
    const response = await upload(await photoFile({ width: 80, height: 60, colour }));
    expect(response.status).toBe(200);
    return (await db.user.findUnique({ where: { id: user.id } })) as {
      [K in keyof typeof user]: (typeof user)[K];
    } & {
      image: string;
    };
  }
  const SAFE_FAILURE = /errorName: 'PrismaClient\w+',\s+code: 'P\d+'/;
  /** Everything that went to the log, by any method: Prisma prints too, and not as an error. */
  async function withLogs<T>(operation: () => Promise<T>) {
    const logs = (['error', 'warn', 'log', 'info', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined)
    );
    try {
      const result = await operation();
      const calls = logs.flatMap((log) => log.mock.calls);
      return { result, logged: inspect(calls, { depth: 9, maxStringLength: null }) };
    } finally {
      logs.forEach((log) => log.mockRestore());
    }
  }
  /** At most one row, and `User.image` is the token of that row or not a photo at all. */
  async function expectConsistent(id: string) {
    const { user, photo: row } = await state(id);
    if (row) expect(user?.image).toBe(`/api/account/photo/${row.token}`);
    else expect(user?.image ?? '').not.toContain('/photo/');
  }

  beforeAll(async () => {
    replaceForNextAuth(request);
    vi.stubEnv('DATABASE_URL', url!);
    vi.stubEnv('AUTH_SECRET', SECRET);
    vi.stubEnv('NEXTAUTH_SECRET', SECRET);
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost');
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    other = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    photo = await import('./route');
    photoByToken = await import('./[token]/route');
    account = await import('../route');
    exported = await import('../export/route');
    users = await import('@/app/api/users/route');
    userById = await import('@/app/api/users/[userId]/route');
    ({ authOptions: options } = await import('@/lib/auth'));
    store = await import('@/lib/avatar-photo');
    accounts = await import('@/lib/account');
    hash = await (await import('bcryptjs')).default.hash(PASSWORD, 4);
  });
  beforeEach(() => jar.clear());
  afterAll(async () => {
    await cleanUp({
      headers: () => replaceForNextAuth({ cookies: original.cookies, headers: original.headers }),
      user: () => db?.user.deleteMany({ where: { id: { in: created } } }),
      db: () => db?.$disconnect(),
      other: () => other?.$disconnect(),
      environment: () => vi.unstubAllEnvs(),
    });
  });

  describe('an upload', () => {
    it('stores a clean, upright picture and gives it to its owner', async () => {
      const user = await add();
      await hold(user);
      for (const [file, colours] of [
        [await photoWithLocation(), null],
        [await rotatedPhoto(), ['red', 'blue']],
      ] as const) {
        const response = await upload(file);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        const { user: saved } = (await response.json()) as { user: { image: string } };
        expect(saved.image).toMatch(/^\/api\/account\/photo\/[\w-]{43}$/);
        await expectConsistent(user.id);
        expect((await state(user.id)).user?.image).toBe(saved.image);

        const shown = await read(saved.image);
        expect(shown.status).toBe(200);
        expect(shown.headers.get('content-type')).toBe('image/webp');
        expect(shown.headers.get('cache-control')).toBe('private, no-store');
        expect(shown.headers.get('x-content-type-options')).toBe('nosniff');
        const bytes = Buffer.from(await shown.arrayBuffer());
        const { format, exif, xmp, orientation } = await sharp(bytes).metadata();
        expect([format, exif, xmp, orientation]).toEqual(['webp', undefined, undefined, undefined]);
        expect(bytes.includes('Fixture camera')).toBe(false);
        if (colours) {
          const { data, info } = await sharp(bytes)
            .removeAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });
          const pixel = (y: number) => [
            ...data.subarray((y * info.width + 100) * 3).subarray(0, 3),
          ];
          const [top, bottom] = [pixel(20), pixel(info.height - 20)];
          expect(top[0]).toBeGreaterThan(top[2]);
          expect(bottom[2]).toBeGreaterThan(bottom[0]);
        }
      }
    });

    it('takes a new token every time, also for the same picture', async () => {
      const user = await addWithPhoto('#c03030');
      const file = await photoFile({ width: 80, height: 60 });
      const tokens = [user.image];
      for (let count = 0; count < 3; count += 1) {
        const response = await upload(file);
        tokens.push(((await response.json()) as { user: { image: string } }).user.image);
      }
      expect(new Set(tokens).size).toBe(4);
      for (const old of tokens.slice(0, 3)) expect((await read(old)).status).toBe(404);
      expect((await read(tokens[3])).status).toBe(200);
      expect(tokens.join()).not.toContain(user.id);
    });

    it('refuses every bad file and leaves the row and the user as they were', async () => {
      const user = await addWithPhoto('#30c030');
      const before = await state(user.id);
      const detailed = await photoFile({ width: 400, height: 400, detailed: true });
      const files: [string, number, Buffer][] = [
        ['PHOTO_TYPE', 415, svgFile()],
        ['PHOTO_TYPE', 415, Buffer.from('text renamed to .jpg')],
        ['PHOTO_TYPE', 415, Buffer.alloc(0)],
        ['PHOTO_ANIMATED', 415, await animatedWebp()],
        ['PHOTO_ANIMATED', 415, await animatedPng()],
        ['PHOTO_DIMENSIONS', 422, await photoFile({ width: 5000, height: 4000, format: 'png' })],
        ['PHOTO_UNREADABLE', 422, detailed.subarray(0, detailed.length / 2)],
        ['PHOTO_TOO_LARGE', 413, Buffer.concat([detailed, Buffer.alloc(1024 * 1024)])],
      ];
      for (const [code, status, file] of files) {
        const response = await upload(file);
        expect([code, response.status]).toEqual([code, status]);
        expect(((await response.json()) as { code: string }).code).toBe(code);
        expect(await state(user.id)).toEqual(before);
      }
      expect((await read(user.image)).status).toBe(200);
    });

    it('is refused to a guest and to nobody, also when the row turned out to be a guest', async () => {
      const file = await photoFile({ width: 20, height: 20 });
      expect((await upload(file)).status).toBe(401);
      const guest = await add({ isGuest: true, guestLastActiveAt: new Date() });
      await hold({ ...guest, isGuest: true });
      expect((await upload(file)).status).toBe(403);
      expect(await store.saveAvatarPhoto(guest.id, new Uint8Array([1]))).toBeNull();
      expect(await state(guest.id)).toEqual({ user: guest, photo: null });
    });
  });

  describe('two people with photos', () => {
    async function pair() {
      const a = await addWithPhoto('#c03030');
      const b = await addWithPhoto('#3030c0');
      return { a, b, before: await state(a.id) };
    }

    it('everybody but the owner gets one and the same refusal', async () => {
      const { a, b } = await pair();
      const guest = await add({ isGuest: true, guestLastActiveAt: new Date() });
      const admin = await add({ role: 'ADMIN' });
      const nobody = () => jar.clear();
      const cases: [string, () => unknown, string][] = [
        ['another person', () => hold(b), a.image],
        ['an administrator', () => hold(admin), a.image],
        ['a guest', () => hold({ ...guest, isGuest: true }), a.image],
        ['nobody', nobody, a.image],
        ['an unknown token', () => hold(a), `/api/account/photo/${'x'.repeat(43)}`],
      ];
      vi.stubEnv('ADMIN_OWNER_ID', admin.id);
      const answers = [];
      for (const [, signIn, path] of cases) {
        await signIn();
        const response = await read(path);
        const { status } = response;
        answers.push({ status, body: await response.text(), headers: [...response.headers] });
      }
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
      expect(answers[0]).toEqual({
        status: 404,
        body: '',
        headers: [
          ['cache-control', 'private, no-store'],
          ['x-content-type-options', 'nosniff'],
        ],
      });
      await hold(a);
      expect((await read(a.image)).status).toBe(200);
    });

    it('nothing that B sends changes the photo of A', async () => {
      const { a, b, before } = await pair();
      const token = a.image.split('/').at(-1)!;
      const names = { id: a.id, userId: a.id, token, image: a.image };
      const file = await photoFile({ width: 50, height: 50 });
      expect((await upload(file, `?userId=${a.id}&token=${token}`)).status).toBe(200);
      expect(await state(a.id)).toEqual(before);
      expect((await upload(JSON.stringify(names))).status).toBe(415);
      expect((await patch({ avatar: a.image, ...names })).status).toBe(400);
      expect((await patch({ avatar: 'egg', ...names })).status).toBe(200);
      expect(await state(b.id)).toMatchObject({
        user: { image: '/avatars/egg.webp' },
        photo: null,
      });
      expect(await state(a.id)).toEqual(before);
    });

    it('a character removes the own photo only, and the deletion of the account too', async () => {
      const { a, b } = await pair();
      const other = await state(b.id);
      await hold(a);
      expect((await patch({ name: 'New' })).status).toBe(200);
      expect((await read(a.image)).status).toBe(200);
      expect((await patch({ avatar: 'milk' })).status).toBe(200);
      expect(await state(a.id)).toMatchObject({
        user: { image: '/avatars/milk.webp' },
        photo: null,
      });
      expect((await read(a.image)).status).toBe(404);

      expect((await upload(await photoFile({ width: 50, height: 50 }))).status).toBe(200);
      const deleted = await account.DELETE(
        new Request('http://localhost/api/account', {
          method: 'DELETE',
          body: JSON.stringify({ password: PASSWORD }),
        })
      );
      expect(deleted.status).toBe(200);
      expect(await state(a.id)).toEqual({ user: null, photo: null });
      expect(await state(b.id)).toEqual(other);
    });
  });

  it('the path and the picture leave through no other answer', async () => {
    const admin = await addWithPhoto('#30c0c0', { role: 'ADMIN' });
    const a = await addWithPhoto('#c0c030');
    const token = a.image.split('/').at(-1)!;
    const shown: string[] = [];
    const keep = async (response: Response) => {
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain(a.email);
      shown.push(text);
    };
    await keep(await exported.GET(new Request('http://localhost/api/account/export')));

    // What next-auth keeps in the token of the session and gives out by /api/auth/session.
    const credentials = options.providers.find(({ id }) => id === 'credentials') as unknown as {
      options: { authorize: (input: object) => Promise<object | null> };
    };
    vi.stubEnv('AUTH_REQUIRE_EMAIL_VERIFICATION', 'false');
    shown.push(
      JSON.stringify(await credentials.options.authorize({ email: a.email, password: PASSWORD }))
    );
    expect(shown.at(-1)).toContain(a.id);

    vi.stubEnv('ADMIN_OWNER_ID', admin.id);
    await hold(admin);
    await keep(await users.GET(new Request('http://localhost/api/users')));
    const put = (body: object) =>
      userById.PUT(
        new Request('http://localhost/api/users', { method: 'PUT', body: JSON.stringify(body) }),
        { params: Promise.resolve({ userId: a.id }) }
      );
    await keep(await put({ name: 'Renamed' }));
    expect(await state(a.id)).toMatchObject({ user: { image: a.image }, photo: { token } });
    for (const text of shown) {
      expect(text).not.toContain(token);
      expect(text).not.toContain('/photo/');
    }

    // An administrator cannot point at a photo, and another picture leaves no photo behind.
    const before = await state(a.id);
    expect((await put({ image: admin.image })).status).toBe(400);
    expect((await put({ image: a.image })).status).toBe(400);
    expect(await state(a.id)).toEqual(before);
    for (const image of ['/avatars/milk.webp', null]) {
      await store.saveAvatarPhoto(a.id, new Uint8Array([1]));
      expect((await put({ image })).status).toBe(200);
      expect(await state(a.id)).toMatchObject({ user: { image }, photo: null });
    }
  });

  it('a failure in the middle leaves the old photo readable', async () => {
    const user = await addWithPhoto('#c030c0');
    const before = await state(user.id);
    // The table refuses the picture after `User.image` has been written.
    await expect(store.saveAvatarPhoto(user.id, new Uint8Array(150 * 1024 + 1))).rejects.toThrow();
    expect(await state(user.id)).toEqual(before);
    expect((await read(user.image)).status).toBe(200);
  });

  it('a database error that quotes the photo leaves neither its token nor its bytes in the log', async () => {
    const user = await addWithPhoto('#c030c0');
    const admin = await add({ role: 'ADMIN' });
    vi.stubEnv('ADMIN_OWNER_ID', admin.id);
    const before = await state(user.id);
    const secrets = [
      user.image.split('/').at(-1)!,
      Buffer.from(before.photo!.bytes).toString('hex').slice(0, 60),
    ];
    const file = await photoFile({ width: 30, height: 30 });
    const context = { params: Promise.resolve({ userId: user.id }) };
    const send = (method: string, body?: object) =>
      new Request('http://localhost/api', { method, body: JSON.stringify(body) });
    const operations: [string, object, () => Promise<Response>][] = [
      ['PUT the photo', user, () => upload(file)],
      ['PATCH the account', user, () => patch({ avatar: 'egg' })],
      ['DELETE the account', user, () => account.DELETE(send('DELETE', { password: PASSWORD }))],
      ['PUT by an administrator', admin, () => userById.PUT(send('PUT', { image: null }), context)],
      ['DELETE by an administrator', admin, () => userById.DELETE(send('DELETE'), context)],
    ];
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION refuse_photo_change() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'fixture refuses % % %', TG_OP, OLD.token, encode(OLD.bytes, 'hex');
      END $$`);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER refuse_photo_change BEFORE UPDATE OR DELETE ON user_avatar_photos
      FOR EACH ROW WHEN (OLD."userId" = '${user.id}') EXECUTE FUNCTION refuse_photo_change()`);
    try {
      for (const [title, caller, operation] of operations) {
        await hold(caller as typeof user);
        const { result, logged } = await withLogs(operation);
        const seen = `${await result.text()} ${logged}`;
        expect([title, result.status]).toEqual([title, 500]);
        expect(seen, title).toMatch(SAFE_FAILURE);
        for (const secret of secrets) expect(seen, title).not.toContain(secret);
        expect(seen, title).not.toContain('fixture refuses');
        expect(await state(user.id), title).toEqual(before);
      }
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER refuse_photo_change ON user_avatar_photos');
      await db.$executeRawUnsafe('DROP FUNCTION refuse_photo_change()');
    }
    await hold(user);
    expect((await read(user.image)).status).toBe(200);
  });

  it('the other changes of a user do not write the picture of the row to the log either', async () => {
    const user = await addWithPhoto('#c030c0');
    const before = await state(user.id);
    const token = user.image.split('/').at(-1)!;
    const { createEmailVerificationToken, createPasswordResetToken } =
      await import('@/lib/auth-tokens');
    const { linkGoogleAccount } = await import('@/lib/google-account');
    const verify = await import('@/app/api/auth/verify/route');
    const reset = await import('@/app/api/auth/reset-password/route');
    const password = await import('../password/route');
    const { email, id } = user;
    const verification = await createEmailVerificationToken(email);
    const recovery = (await createPasswordResetToken(email)) as unknown;
    const recoveryToken =
      typeof recovery === 'string' ? recovery : (recovery as { token: string }).token;
    const post = (body: object) =>
      new Request('http://localhost/api', { method: 'POST', body: JSON.stringify(body) });
    const operations: Record<string, () => Promise<unknown>> = {
      'the confirmation of the address': () =>
        verify.GET(
          new Request(`http://localhost/api/auth/verify?token=${verification}&email=${email}`)
        ),
      'the reset of the password': () =>
        reset.POST(post({ email, token: recoveryToken, password: 'password22' })),
      'the change of the password': () =>
        password.POST(post({ currentPassword: PASSWORD, newPassword: 'password22' })),
      // next-auth writes this message into the address of its error page.
      'the link to Google': () =>
        linkGoogleAccount({ userId: id, sessionId: 's', createdAt: user.createdAt }, 'subject', {
          email,
          email_verified: true,
        }).catch((error: Error) => error.message),
    };
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION refuse_user_change() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'fixture refuses %', OLD.image; END $$`);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER refuse_user_change BEFORE UPDATE ON users
      FOR EACH ROW WHEN (OLD.id = '${id}') EXECUTE FUNCTION refuse_user_change()`);
    try {
      for (const [title, operation] of Object.entries(operations)) {
        const { result, logged } = await withLogs(operation);
        const answer =
          result instanceof Response
            ? `${result.headers.get('location')} ${await result.text()}`
            : String(result);
        expect(logged, title).toMatch(SAFE_FAILURE);
        expect(`${answer} ${logged}`, title).not.toContain(token);
        expect(await state(id), title).toEqual(before);
      }
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER refuse_user_change ON users');
      await db.$executeRawUnsafe('DROP FUNCTION refuse_user_change()');
    }
  });

  it('the check of a backup knows the photos that the application stores', async () => {
    const sql = readFileSync('scripts/backup/container/photo-references.sql', 'utf8');
    const broken = async () => {
      const [row] = await db.$queryRawUnsafe<Record<string, string>[]>(sql);
      return Number(Object.values(row)[0]);
    };
    const others = await broken();
    const a = await addWithPhoto('#c03030');
    const b = await addWithPhoto('#3030c0');
    expect(await broken()).toBe(others);
    const { photo: row } = await state(a.id);
    await db.userAvatarPhoto.delete({ where: { userId: a.id } });
    expect(await broken()).toBe(others + 1);
    await db.user.update({ where: { id: a.id }, data: { image: b.image } });
    expect(await broken()).toBe(others + 1);
    await db.user.update({ where: { id: a.id }, data: { image: a.image } });
    await db.userAvatarPhoto.create({ data: row! });
    expect(await broken()).toBe(others);
    await hold(a);
    expect((await patch({ avatar: 'milk' })).status).toBe(200);
    await db.user.delete({ where: { id: b.id } });
    expect(await broken()).toBe(others);
  });

  it('a failure of the commit undoes both writes, of an upload and of a choice', async () => {
    const user = await addWithPhoto('#30c0c0');
    const before = await state(user.id);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Runs at the end of the transaction, when the user and the photo are both written.
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'fixture refuses the commit'; END $$`);
    try {
      await db.$executeRawUnsafe(`
        CREATE CONSTRAINT TRIGGER refuse_commit AFTER UPDATE ON users
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (OLD.id = '${user.id}') EXECUTE FUNCTION refuse_commit()`);
      expect((await upload(await photoFile({ width: 30, height: 30 }))).status).toBe(500);
      expect(await state(user.id)).toEqual(before);
      expect((await patch({ avatar: 'egg' })).status).toBe(500);
    } finally {
      log.mockRestore();
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_commit ON users');
      await db.$executeRawUnsafe('DROP FUNCTION refuse_commit()');
    }
    expect(await state(user.id)).toEqual(before);
    expect((await read(user.image)).status).toBe(200);
  });

  describe('at the same time', () => {
    /** Runs the two in the given order: both wait for the same row, and then it is released. */
    async function race(id: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
      const waiting = async (count: number) => {
        for (let turn = 0; turn < 500; turn += 1) {
          const [{ blocked }] = await db.$queryRaw<{ blocked: number }[]>`
            SELECT count(*)::int AS blocked FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (blocked === count) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`Expected ${count} waiting for the row`);
      };
      let running: Promise<PromiseSettledResult<unknown>[]> | undefined;
      await other.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
          const one = first();
          one.catch(() => undefined);
          await waiting(1);
          const two = second();
          two.catch(() => undefined);
          await waiting(2);
          running = Promise.allSettled([one, two]);
        },
        { timeout: 20_000 }
      );
      return running!;
    }
    const bytes = (value: number) => new Uint8Array(1000).fill(value);
    const operations = {
      upload: (id: string) => store.saveAvatarPhoto(id, bytes(1)),
      'another upload': (id: string) => store.saveAvatarPhoto(id, bytes(2)),
      choice: (id: string) => accounts.changeAccountProfile({ userId: id, avatar: 'egg' }),
      deletion: (id: string) => accounts.deleteAccount({ userId: id, password: PASSWORD }),
      'change by an administrator': (id: string) =>
        db.$transaction([
          db.user.update({ where: { id }, data: { image: null } }),
          db.userAvatarPhoto.deleteMany({ where: { userId: id } }),
        ]),
    };
    type Operation = keyof typeof operations;
    const expected: Record<Operation, (id: string) => Promise<void>> = {
      upload: async (id) => expect((await state(id)).photo?.bytes[0]).toBe(1),
      'another upload': async (id) => expect((await state(id)).photo?.bytes[0]).toBe(2),
      choice: async (id) =>
        expect(await state(id)).toMatchObject({
          user: { image: '/avatars/egg.webp' },
          photo: null,
        }),
      deletion: async (id) => expect(await state(id)).toEqual({ user: null, photo: null }),
      'change by an administrator': async (id) =>
        expect(await state(id)).toMatchObject({ user: { image: null }, photo: null }),
    };
    const pairs: [Operation, Operation][] = [
      ['upload', 'another upload'],
      ['upload', 'choice'],
      ['choice', 'upload'],
      ['upload', 'deletion'],
      ['deletion', 'upload'],
      ['choice', 'deletion'],
      ['upload', 'change by an administrator'],
      ['change by an administrator', 'upload'],
    ];
    describe.each([true, false])('with a photo before: %s', (hasPhoto) => {
      it.each(pairs)('%s, then %s', async (first, second) => {
        const user = await add();
        if (hasPhoto) await store.saveAvatarPhoto(user.id, bytes(9));
        const results = await race(
          user.id,
          () => operations[first](user.id),
          () => operations[second](user.id)
        );
        expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled']);
        await expectConsistent(user.id);
        // The last one wins, except that nothing brings a deleted account back.
        await expected[first === 'deletion' ? 'deletion' : second](user.id);
      });
    });

    it('many at once, without an order: no deadlock and no photo without its user', async () => {
      const user = await add();
      for (let round = 0; round < 5; round += 1) {
        const results = await Promise.allSettled(
          (['upload', 'choice', 'another upload', 'choice', 'upload'] as const).map((name) =>
            operations[name](user.id)
          )
        );
        expect(results.map(({ status }) => status)).toEqual(Array(5).fill('fulfilled'));
        await expectConsistent(user.id);
      }
      const results = await Promise.allSettled(
        (['upload', 'deletion', 'another upload', 'choice'] as const).map((name) =>
          operations[name](user.id)
        )
      );
      expect(results.map(({ status }) => status)).toEqual(Array(4).fill('fulfilled'));
      expect(await state(user.id)).toEqual({ user: null, photo: null });
    });
  });
});
