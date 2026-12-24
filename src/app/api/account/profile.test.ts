// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
  users: new Map<string, { id: string; name: string | null; role: string; isGuest: boolean }>(),
  requireUser: vi.fn(),
  checkRateLimit: vi.fn(),
  updateMany: vi.fn(),
  deletePhoto: vi.fn(),
}));

vi.mock('@/lib/auth-guards', () => ({ requireUser: doubles.requireUser }));
vi.mock('@/lib/auth-security', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-security')>()),
  checkRateLimit: doubles.checkRateLimit,
}));
vi.mock('@/lib/prisma', () => {
  const prisma = {
    user: {
      updateMany: doubles.updateMany,
      findUnique: async ({ where }: { where: { id: string } }) =>
        doubles.users.get(where.id) ?? null,
    },
    // The choice of a character also removes the own photo, in one transaction.
    userAvatarPhoto: { deleteMany: doubles.deletePhoto },
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
  };
  return { prisma };
});

import { PATCH } from './route';

const patch = (body: string, locale = 'en') =>
  PATCH(
    new Request('http://localhost/api/account', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` },
      body,
    })
  );
const patchName = (name: unknown, locale?: string) => patch(JSON.stringify({ name }), locale);
const signIn = (id: string, isGuest = false) =>
  doubles.requireUser.mockResolvedValue({ session: { user: { id, role: 'USER', isGuest } } });
const nameOf = (id: string) => doubles.users.get(id)?.name;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  doubles.users.clear();
  doubles.users.set('alice', { id: 'alice', name: 'Alice', role: 'USER', isGuest: false });
  doubles.users.set('bob', { id: 'bob', name: 'Bob', role: 'USER', isGuest: false });
  doubles.users.set('guest', { id: 'guest', name: null, role: 'USER', isGuest: true });
  doubles.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 1, resetAt: 0 });
  doubles.updateMany.mockImplementation(async ({ where, data }) => {
    const rows = [...doubles.users.values()].filter((row) =>
      Object.entries(where).every(([key, value]) => row[key as keyof typeof row] === value)
    );
    rows.forEach((row) => Object.assign(row, data));
    return { count: rows.length };
  });
  signIn('alice');
});

describe('PATCH /api/account', () => {
  it('changes only the name of the session account, whatever else the body names', async () => {
    const res = await patch(
      JSON.stringify({
        name: '  Alice Cooper ',
        id: 'bob',
        userId: 'bob',
        email: 'bob@example.com',
        role: 'ADMIN',
        isGuest: true,
        image: 'https://example.com/x.png',
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { name: 'Alice Cooper' } });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(doubles.users.get('alice')).toEqual({
      id: 'alice',
      name: 'Alice Cooper',
      role: 'USER',
      isGuest: false,
    });
    expect(nameOf('bob')).toBe('Bob');
    expect(doubles.deletePhoto).not.toHaveBeenCalled();
    expect(doubles.updateMany.mock.calls.map(([args]) => args.data)).toEqual([
      { name: 'Alice Cooper' },
    ]);
  });

  it.each([
    ['one character', 'A'],
    ['80 characters', 'я'.repeat(80)],
    ['80 characters outside the basic plane', '🍎'.repeat(80)],
    ['an emoji held together by joiners', 'Аня 👩‍👩‍👧'],
    ['80 characters after trimming', ` ${'a'.repeat(80)} `],
  ])('accepts %s', async (_title, name) => {
    expect((await patchName(name)).status).toBe(200);
    expect(nameOf('alice')).toBe(name.trim());
  });

  it.each([
    [null, 'required'],
    ['', 'required'],
    [' \t\n ', 'required'],
    ['\u200B\u200D', 'required'],
    ['\u3164', 'required'],
    ['a'.repeat(81), 'tooLong'],
    ['🍎'.repeat(81), 'tooLong'],
    ['Al\u0000ice', 'controlCharacter'],
    ['Al\nice', 'controlCharacter'],
    ['Al\u007Fice', 'controlCharacter'],
    ['Al\u2028ice', 'controlCharacter'],
    ['\u202Eecila', 'controlCharacter'],
    ['Al\uD800ice', 'controlCharacter'],
  ])('refuses the name %j as %s and changes nothing', async (name, issue) => {
    const res = await patchName(name);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'NAME_INVALID', issue });
    expect(doubles.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['an absent name', '{}'],
    ['a misspelled field', '{"Name":"Eve"}'],
    ['a number', '{"name":5}'],
    ['an object', '{"name":{"set":"Eve"}}'],
    ['an array body', '["name"]'],
    ['a null body', 'null'],
    ['a text body', '"name"'],
    ['broken JSON', '{'],
    ['an empty body', ''],
  ])('refuses %s as a malformed request, not as an empty name', async (_title, body) => {
    const res = await patch(body);

    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_REQUEST');
    expect(doubles.updateMany).not.toHaveBeenCalled();
  });

  it('stores the character of the caller, and the name with it when it is sent', async () => {
    const res = await patch('{"avatar":"egg","id":"bob","image":"https://example.com/x.png"}');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { image: '/avatars/egg.webp' } });
    const both = await patch('{"name":" Ann ","avatar":"milk"}');
    expect(await both.json()).toEqual({ user: { name: 'Ann', image: '/avatars/milk.webp' } });
    expect(doubles.deletePhoto.mock.calls).toEqual(Array(2).fill([{ where: { userId: 'alice' } }]));
    // One statement for the two fields: they are written together or not at all.
    expect(doubles.updateMany.mock.calls.map(([args]) => args)).toEqual([
      { where: { id: 'alice', isGuest: false }, data: { image: '/avatars/egg.webp' } },
      {
        where: { id: 'alice', isGuest: false },
        data: { name: 'Ann', image: '/avatars/milk.webp' },
      },
    ]);
  });

  it.each([null, '', 'pear', 'EGG', '/avatars/egg.webp', 'https://example.com/x.png', 5, ['egg']])(
    'refuses the avatar %j, also next to a good name, and changes nothing',
    async (avatar) => {
      for (const body of [{ avatar }, { name: 'Eve', avatar }]) {
        const res = await patch(JSON.stringify(body));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'Choose one of the characters',
          code: 'AVATAR_INVALID',
        });
      }
      expect(doubles.updateMany).not.toHaveBeenCalled();
    }
  );

  it.each([
    [null, 'NAME_INVALID'],
    ['', 'NAME_INVALID'],
    [5, 'INVALID_REQUEST'],
  ])('refuses a good avatar with the name %j and changes nothing', async (name, code) => {
    const res = await patch(JSON.stringify({ name, avatar: 'egg' }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(code);
    expect(doubles.updateMany).not.toHaveBeenCalled();
  });

  it('refuses the avatar of a guest, whatever the session says', async () => {
    for (const isGuest of [true, false]) {
      signIn('guest', isGuest);
      expect((await patch('{"avatar":"egg"}')).status).toBe(403);
    }
    expect(doubles.users.get('guest')).not.toHaveProperty('image');
    expect(doubles.deletePhoto).not.toHaveBeenCalled();
  });

  it('refuses a signed-out caller with the answer of the guard', async () => {
    doubles.requireUser.mockResolvedValue(Response.json({ error: 'no' }, { status: 401 }));
    expect((await patchName('Eve')).status).toBe(401);
    expect(doubles.checkRateLimit).not.toHaveBeenCalled();
    expect(doubles.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a guest', async () => {
    signIn('guest', true);
    const res = await patchName('Eve');
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('GUEST_PROFILE');
    expect(doubles.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a guest row also when the session says it is an account', async () => {
    signIn('guest', false);
    expect((await patchName('Eve')).status).toBe(403);
    expect(nameOf('guest')).toBeNull();
  });

  it('answers 401 when the account is gone', async () => {
    signIn('deleted');
    const res = await patchName('Eve');
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe('UNAUTHORIZED');
  });

  it('is limited per account and writes nothing above the limit', async () => {
    doubles.checkRateLimit.mockResolvedValue({
      allowed: false,
      remaining: 0,
      resetAt: Date.now() + 60_000,
    });
    const res = await patchName('Eve');

    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(doubles.checkRateLimit.mock.calls[0][0]).toEqual({
      key: 'account:profile:alice',
      limit: 20,
      windowMs: 15 * 60 * 1000,
    });
    expect(nameOf('alice')).toBe('Alice');
  });

  it('reports a failed write as a failure', async () => {
    doubles.updateMany.mockRejectedValue(new Error('connection lost'));
    const res = await patchName('Eve');
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe('PROFILE_UPDATE_FAILED');
  });

  it.each([
    ['ru', 'Введите имя'],
    ['en', 'Enter a name'],
    ['es', 'Introduce un nombre'],
  ])('answers in the language of the request: %s', async (locale, text) => {
    expect((await (await patchName('', locale)).json()).error).toBe(text);
  });
});
