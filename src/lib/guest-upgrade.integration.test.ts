// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GUEST_UPGRADE_INTENT_COOKIE as UPGRADE_INTENT_COOKIE } from './guest-upgrade-intent';

/**
 * Real-PostgreSQL checks of guest upgrades (AGE-1667): Google sign-in and email registration of the
 * same guest, collisions with an existing account, races between the two providers, verification
 * side effects, and the GUEST_REGISTERED milestone with or without the analytics cookie.
 *
 * Runs only when INTEGRATION_DATABASE_URL points at a disposable local database, e.g.:
 *   INTEGRATION_DATABASE_URL=postgresql://postgres:…@127.0.0.1:<port>/clickmoji_integration \
 *     npx vitest run src/lib/guest-upgrade.integration
 * The URL is refused unless it names localhost, so no shared or production database can be used.
 */
const url = process.env.INTEGRATION_DATABASE_URL;
const isLocal = url ? ['localhost', '127.0.0.1'].includes(new URL(url).hostname) : false;
const SECRET = `integration-${randomUUID()}`;

if (url && isLocal) {
  process.env.AUTH_SECRET = SECRET;
  delete process.env.NEXTAUTH_SECRET;
}

const jar = vi.hoisted(() => ({ cookies: new Map<string, string>() }));
const mail = vi.hoisted(() => ({
  verificationRequired: false,
  sent: 0,
  error: null as null | Error,
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = jar.cookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
  headers: async () => ({ get: () => null }),
}));
vi.mock('@/lib/email', () => ({
  isEmailVerificationRequired: () => mail.verificationRequired,
  sendVerificationEmail: async () => {
    if (mail.error) throw mail.error;
    mail.sent += 1;
  },
}));
vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }) };
});

vi.mock('@/lib/auth-guards', () => ({ requireAdmin: async () => ({}) }));

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_COOKIE = 'next-auth.session-token';
const FUNNEL_COOKIE = 'clickmoji_funnel_guest';

type SignInArgs = {
  user: { id: string; email?: string | null; name?: string | null; image?: string | null };
  account: { provider: string; type: string; providerAccountId: string } | null;
  profile?: Record<string, unknown>;
};

describe.skipIf(!url || !isLocal)('guest upgrade on PostgreSQL', () => {
  const tag = `upg-${randomUUID()}`;
  let prisma: import('@prisma/client').PrismaClient;
  let POST: (request: Request) => Promise<Response>;
  let PUT: typeof import('@/app/api/users/[userId]/route').PUT;
  let encode: typeof import('next-auth/jwt').encode;
  let authOptions: typeof import('./auth').authOptions;
  let guestUpgradeAuthOptions: typeof import('./auth').guestUpgradeAuthOptions;
  let upgradeSignInCallback: (args: SignInArgs) => Promise<boolean>;
  let signInCallback: (args: SignInArgs) => Promise<boolean>;
  let jwtCallback: (args: {
    token: Record<string, unknown>;
    user?: unknown;
    account?: unknown;
  }) => Promise<Record<string, unknown>>;
  let signGuestId: typeof import('./funnel').signGuestId;
  let mintGuestUpgradeIntent: typeof import('./guest-promotion').mintGuestUpgradeIntent;

  function uniqueEmail(label: string) {
    return `${label}-${randomUUID().slice(0, 8)}-${tag}@example.test`;
  }

  async function insertGuest(label: string, lastActive: Date = new Date()) {
    const row = await prisma.user.create({
      data: {
        email: `guest_${randomUUID()}@guest.clickmoji.invalid`,
        isGuest: true,
        role: 'USER',
        createdAt: lastActive,
        guestLastActiveAt: lastActive,
        name: label,
      },
      select: { id: true, createdAt: true },
    });
    await prisma.list.createMany({
      data: Array.from({ length: 5 }, (_, index) => ({
        name: `${label}-${index}`,
        userId: row.id,
        isActive: index === 0,
      })),
    });
    return row;
  }

  async function insertAccount(email: string) {
    const row = await prisma.user.create({ data: { email, password: 'hashed:fixture' } });
    return row;
  }

  function editEmail(userId: string, email: string) {
    return PUT(
      new Request(`http://localhost/api/users/${userId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      }),
      { params: Promise.resolve({ userId }) }
    );
  }

  async function sessionToken(userId: string, issuedAt: number) {
    return encode({
      token: {
        id: userId,
        sub: userId,
        role: 'USER',
        email: 'guest',
        isGuest: true,
        sessionIssuedAt: issuedAt,
      },
      secret: SECRET,
      maxAge: 60,
    });
  }

  /** Puts a guest session (and optionally the analytics cookie) into the browser's cookie jar. */
  async function holdGuest(userId: string, createdAt: Date, funnelGuest?: string) {
    jar.cookies.clear();
    jar.cookies.set(
      SESSION_COOKIE,
      await sessionToken(userId, Math.floor(createdAt.getTime() / 1000))
    );
    if (funnelGuest) {
      jar.cookies.set(FUNNEL_COOKIE, signGuestId(funnelGuest) ?? '');
    }
  }

  function register(email: string) {
    return POST(
      new Request('http://localhost/api/auth/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: [
            'NEXT_LOCALE=en',
            ...[...jar.cookies].map(([name, value]) => `${name}=${encodeURIComponent(value)}`),
          ].join('; '),
        },
        body: JSON.stringify({ email, password: 'password1', name: 'Racer' }),
      })
    );
  }

  /**
   * Arms an explicit upgrade for one guest (AGE-1667): the signed intent cookie names the guest's
   * User.id and the round trip's OAuth state. The Google round trip is the same `google` provider;
   * the explicit callback is the upgrade NextAuth instance's, as the route dispatches it.
   */
  async function setUpgradeIntent(guestUserId: string) {
    jar.cookies.set(
      UPGRADE_INTENT_COOKIE,
      await mintGuestUpgradeIntent(guestUserId, 'state-of-the-attempt')
    );
  }

  async function googleSignIn(
    email: string,
    options: { verified?: boolean; sub?: string; explicit?: string } = {}
  ) {
    const sub = options.sub ?? `google-${randomUUID()}`;
    // The intent cookie is minted asynchronously: it must be in the jar before the callback reads it.
    if (options.explicit) await setUpgradeIntent(options.explicit);
    const callback = options.explicit ? upgradeSignInCallback : signInCallback;
    return callback({
      user: { id: sub, email, name: 'Google Name', image: 'https://img.example.test/a.png' },
      account: {
        provider: 'google',
        type: 'oauth',
        providerAccountId: sub,
      },
      profile: { sub, email, email_verified: options.verified ?? true, name: 'Google Name' },
    });
  }

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    const target = await createDatabase(url);
    // Enable the callback under test without depending on a real Google project.
    vi.stubEnv('GOOGLE_CLIENT_ID', 'fixture.test');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'fixture-only');
    const { PrismaClient } = await import('@prisma/client');
    const { createPrismaPgAdapter } = await import('./prisma-adapter');
    prisma = new PrismaClient({ adapter: createPrismaPgAdapter(target) });
    ({ POST } = await import('@/app/api/auth/register/route'));
    ({ PUT } = await import('@/app/api/users/[userId]/route'));
    ({ encode } = await import('next-auth/jwt'));
    ({ authOptions, guestUpgradeAuthOptions } = await import('./auth'));
    signInCallback = authOptions.callbacks!.signIn as unknown as typeof signInCallback;
    upgradeSignInCallback = guestUpgradeAuthOptions(false)!.callbacks!
      .signIn as unknown as typeof upgradeSignInCallback;
    jwtCallback = authOptions.callbacks!.jwt as unknown as typeof jwtCallback;
    ({ signGuestId } = await import('./funnel'));
    ({ mintGuestUpgradeIntent } = await import('./guest-promotion'));
  });

  beforeEach(() => {
    jar.cookies.clear();
    mail.verificationRequired = false;
    mail.sent = 0;
    mail.error = null;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterAll(() => prisma?.$disconnect());

  describe('case-insensitive email write conflicts', () => {
    it.each([1, 2])(
      'refuses standalone registration when %i historical rows match',
      async (count) => {
        const email = uniqueEmail('standalone');
        const owners = [await insertAccount(`S${email.slice(1)}`)];
        if (count === 2) owners.push(await insertAccount(email.toUpperCase()));
        mail.verificationRequired = true;

        const response = await register(email);

        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe('This email is already registered — sign in');
        expect(mail.sent).toBe(0);
        expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
        expect(await prisma.emailVerificationToken.count({ where: { email } })).toBe(0);
        for (const owner of owners) {
          expect(await prisma.user.findUnique({ where: { id: owner.id } })).toEqual(owner);
        }
      }
    );

    it('refuses email promotion for a mixed-case owner and leaves the guest unchanged', async () => {
      const guest = await insertGuest('case-conflict');
      const before = await prisma.user.findUniqueOrThrow({ where: { id: guest.id } });
      const email = uniqueEmail('case-conflict');
      const owner = await insertAccount(`C${email.slice(1)}`);
      mail.verificationRequired = true;
      await holdGuest(guest.id, guest.createdAt);

      const response = await register(email);

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('This email is already registered — sign in');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(mail.sent).toBe(0);
      expect(await prisma.user.findUnique({ where: { id: guest.id } })).toEqual(before);
      expect(await prisma.user.findUnique({ where: { id: owner.id } })).toEqual(owner);
      expect(await prisma.emailVerificationToken.count({ where: { email } })).toBe(0);
      expect(await prisma.funnelEvent.count({ where: { userId: guest.id } })).toBe(0);
      expect(await prisma.list.count({ where: { userId: guest.id } })).toBe(5);
    });

    it('refuses an administrative email change to a mixed-case owner', async () => {
      const email = uniqueEmail('admin-conflict');
      const owner = await insertAccount(`A${email.slice(1)}`);
      const target = await insertAccount(uniqueEmail('admin-target'));

      const response = await editEmail(target.id, email);

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Email is already taken by another user');
      expect(await prisma.user.findUnique({ where: { id: target.id } })).toEqual(target);
      expect(await prisma.user.findUnique({ where: { id: owner.id } })).toEqual(owner);
    });

    it('normalizes an administrative edit of the same account address', async () => {
      const email = uniqueEmail('admin-self');
      const account = await insertAccount(`A${email.slice(1)}`);

      const response = await editEmail(account.id, ` ${email.toUpperCase()} `);

      expect(response.status).toBe(200);
      expect((await response.json()).email).toBe(email);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({
        email,
      });
    });
  });

  describe('Google sign-in from a guest session', () => {
    it('promotes the guest in place: same User.id, lists kept, no second account', async () => {
      const guest = await insertGuest('g-google');
      const email = uniqueEmail('google-promote');
      await holdGuest(guest.id, guest.createdAt, `funnel-${tag}-g1`);

      const allowed = await googleSignIn(email, { explicit: guest.id });
      expect(allowed).toBe(true);

      const row = await prisma.user.findUniqueOrThrow({
        where: { id: guest.id },
        select: { isGuest: true, email: true, emailVerified: true, password: true, name: true },
      });
      expect(row).toMatchObject({ isGuest: false, email, password: null, name: 'Google Name' });
      expect(row.emailVerified).toBeInstanceOf(Date);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
      expect(await prisma.list.count({ where: { userId: guest.id } })).toBe(5);
    });

    it('the signIn callback hands NextAuth the guest id, and the new token is an ordinary session', async () => {
      const guest = await insertGuest('g-token');
      const email = uniqueEmail('google-token');
      await holdGuest(guest.id, guest.createdAt);
      const user = { id: 'google-sub-raw', email, name: 'G', image: null } as SignInArgs['user'];
      await setUpgradeIntent(guest.id);
      const account = {
        provider: 'google',
        type: 'oauth',
        providerAccountId: 'raw',
      };

      const allowed = await upgradeSignInCallback({
        user,
        account,
        profile: { email, email_verified: true },
      });
      expect(allowed).toBe(true);
      expect(user.id).toBe(guest.id);

      const token = await jwtCallback({
        token: {},
        user,
        account,
      });
      expect(token).toMatchObject({ id: guest.id, sub: guest.id, isGuest: false });
    });

    it('the pre-upgrade guest token is rejected once the row is an account', async () => {
      const guest = await insertGuest('g-old-token');
      const email = uniqueEmail('google-old');
      await holdGuest(guest.id, guest.createdAt);
      const oldToken = {
        id: guest.id,
        sub: guest.id,
        role: 'USER',
        email: 'guest',
        isGuest: true,
        sessionIssuedAt: Math.floor(guest.createdAt.getTime() / 1000),
      };
      expect(await googleSignIn(email, { explicit: guest.id })).toBe(true);

      await expect(jwtCallback({ token: oldToken })).rejects.toThrow(
        'Guest session superseded by account'
      );
    });

    it('refuses an unverified Google address and leaves the guest untouched', async () => {
      const guest = await insertGuest('g-unverified');
      const email = uniqueEmail('google-unverified');
      await holdGuest(guest.id, guest.createdAt);

      expect(await googleSignIn(email, { verified: false, explicit: guest.id })).toBe(
        '/register?upgrade=unverified'
      );

      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: true,
      });
      expect(await prisma.user.count({ where: { email } })).toBe(0);
    });

    it('an explicit upgrade to an email an account already holds is refused: no switch, no merge', async () => {
      const guest = await insertGuest('g-collide');
      const existing = await prisma.user.create({
        data: { email: uniqueEmail('google-existing'), password: 'hashed:x', name: 'Owner' },
        select: { id: true, email: true },
      });
      await holdGuest(guest.id, guest.createdAt);
      await setUpgradeIntent(guest.id);

      const user = {
        id: 'g-sub-collide',
        email: existing.email,
        name: 'G',
        image: null,
      } as SignInArgs['user'];
      expect(
        await upgradeSignInCallback({
          user,
          account: {
            provider: 'google',
            type: 'oauth',
            providerAccountId: 'collide',
          },
          profile: { email: existing.email, email_verified: true },
        })
      ).toBe('/register?upgrade=email-taken');

      expect(user.id).toBe('g-sub-collide');
      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: true,
      });
      expect(await prisma.list.count({ where: { userId: guest.id } })).toBe(5);
      expect(await prisma.user.count({ where: { email: existing.email } })).toBe(1);
    });

    it('ordinary Google sign-in to a bound account leaves the guest alone', async () => {
      const guest = await insertGuest('g-collide-plain');
      const existing = await prisma.user.create({
        data: {
          email: uniqueEmail('google-plain'),
          googleSubject: `plain-${tag}`,
          password: 'hashed:x',
          name: 'Owner',
        },
        select: { id: true, email: true },
      });
      await holdGuest(guest.id, guest.createdAt);

      const user = {
        id: 'g-sub-plain',
        email: existing.email,
        name: 'G',
        image: null,
      } as SignInArgs['user'];
      expect(
        await signInCallback({
          user,
          account: { provider: 'google', type: 'oauth', providerAccountId: `plain-${tag}` },
          profile: { email: existing.email, email_verified: true },
        })
      ).toBe(true);

      expect(user.id).toBe(existing.id);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: true,
      });
      expect(await prisma.list.count({ where: { userId: guest.id } })).toBe(5);
    });

    it('ordinary Google sign-in with a live guest cookie never promotes the guest, even with an armed intent', async () => {
      const guest = await insertGuest('g-ordinary');
      const email = uniqueEmail('google-ordinary');
      await holdGuest(guest.id, guest.createdAt);
      await setUpgradeIntent(guest.id);

      expect(await googleSignIn(email)).toBe(true);

      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: true,
      });
      const created = await prisma.user.findUniqueOrThrow({
        where: { email },
        select: { id: true },
      });
      expect(created.id).not.toBe(guest.id);
    });

    it('a guest cookie whose row cleanup removed is no guest: a plain Google sign-in creates its account', async () => {
      const gone = await insertGuest('g-gone');
      await prisma.user.delete({ where: { id: gone.id } });
      const email = uniqueEmail('google-gone');
      await holdGuest(gone.id, gone.createdAt);

      expect(await googleSignIn(email, { explicit: gone.id })).toBe('/register?upgrade=expired');
      expect(await prisma.user.count({ where: { email } })).toBe(0);
    });

    it('a guest cookie whose row cleanup removed is no guest for ordinary Google sign-in: a plain account is created', async () => {
      const gone = await insertGuest('g-gone-plain');
      await prisma.user.delete({ where: { id: gone.id } });
      const email = uniqueEmail('google-gone-plain');
      await holdGuest(gone.id, gone.createdAt);

      expect(await googleSignIn(email)).toBe(true);
      const created = await prisma.user.findUniqueOrThrow({
        where: { email },
        select: { id: true },
      });
      expect(created.id).not.toBe(gone.id);
    });

    it('writes one GUEST_REGISTERED for the promotion, also without the analytics cookie', async () => {
      const guest = await insertGuest('g-funnel-none');
      const email = uniqueEmail('google-funnel');
      await holdGuest(guest.id, guest.createdAt);

      expect(await googleSignIn(email, { explicit: guest.id })).toBe(true);

      const events = await prisma.funnelEvent.findMany({
        where: { userId: guest.id, type: 'GUEST_REGISTERED' },
        select: { guestId: true },
      });
      expect(events).toEqual([{ guestId: null }]);
      expect(
        await prisma.funnelEvent.count({ where: { userId: guest.id, type: 'REGISTER' } })
      ).toBe(0);
    });
  });

  it('atomically assigns a Google subject to only one account and keeps both passwords', async () => {
    const { linkGoogleAccount } = await import('./google-account');
    const first = await prisma.user.create({
      data: { email: uniqueEmail('link-first'), password: 'first-fixture-hash' },
    });
    const second = await prisma.user.create({
      data: { email: uniqueEmail('link-second'), password: 'second-fixture-hash' },
    });
    const subject = `subject-${tag}`;

    const outcomes = await Promise.all(
      [first, second].map(({ id, createdAt, email }) =>
        linkGoogleAccount({ userId: id, createdAt, sessionId: id }, subject, {
          email,
          email_verified: true,
        })
      )
    );
    expect(outcomes.toSorted()).toEqual(['conflict', 'linked']);
    const rows = await prisma.user.findMany({ where: { id: { in: [first.id, second.id] } } });
    expect(rows.filter(({ googleSubject }) => googleSubject === subject)).toHaveLength(1);
    expect(rows.find(({ id }) => id === first.id)?.password).toBe(first.password);
    expect(rows.find(({ id }) => id === second.id)?.password).toBe(second.password);
  });

  it('consumes one linking request only once across concurrent database calls', async () => {
    const { storeGoogleLinkRequest, consumeGoogleLinkRequest } = await import('./google-account');
    const session = { userId: `acct-${tag}`, sessionId: `session-${tag}`, createdAt: new Date() };
    const state = randomUUID();
    await storeGoogleLinkRequest(session, state);
    await expect(consumeGoogleLinkRequest({ ...session, sessionId: 'other' }, state)).resolves.toBe(
      false
    );
    const outcomes = await Promise.all([
      consumeGoogleLinkRequest(session, state),
      consumeGoogleLinkRequest(session, state),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });

  describe('races between email registration and Google for one guest', () => {
    // These call the promotion functions directly: the cookie jar is process-wide, so concurrent
    // signIn callbacks could not each see their own guest. The database still interleaves the writes.
    let promoteGuestAccount: typeof import('./guest-promotion').promoteGuestAccount;
    let promoteGuestWithGoogleIdentity: typeof import('./guest-promotion').promoteGuestWithGoogleIdentity;

    beforeAll(async () => {
      ({ promoteGuestAccount, promoteGuestWithGoogleIdentity } = await import('./guest-promotion'));
    });

    it('email and Google promotions of one guest at once: exactly one promotion commits', async () => {
      const guest = await insertGuest('race-mixed');
      const email = uniqueEmail('race-mixed');

      const [byEmail, byGoogle] = await Promise.all([
        promoteGuestAccount({
          userId: guest.id,
          guestId: `funnel-${tag}-race`,
          email,
          passwordHash: 'hashed:password1',
          name: 'Racer',
          emailVerified: null,
        }),
        promoteGuestWithGoogleIdentity({
          userId: guest.id,
          guestId: `funnel-${tag}-race`,
          email,
          googleSubject: `race-google-${tag}-0`,
          name: 'Racer',
          image: null,
        }),
      ]);

      const outcomes = [byEmail.status, byGoogle.status].sort();
      expect(outcomes.filter((status) => status === 'promoted')).toHaveLength(1);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: false,
        email,
      });
      expect(
        await prisma.funnelEvent.count({ where: { userId: guest.id, type: 'GUEST_REGISTERED' } })
      ).toBe(1);
    });

    it('two guests race for one Google address: one promotes, the other is refused and stays a guest', async () => {
      const first = await insertGuest('gg-first');
      const second = await insertGuest('gg-second');
      const email = uniqueEmail('gg-race');

      const [a, b] = await Promise.all([
        promoteGuestWithGoogleIdentity({
          userId: first.id,
          guestId: `funnel-${tag}-gg1`,
          email,
          googleSubject: `race-google-${tag}-1`,
          name: null,
          image: null,
        }),
        promoteGuestWithGoogleIdentity({
          userId: second.id,
          guestId: `funnel-${tag}-gg2`,
          email,
          googleSubject: `race-google-${tag}-2`,
          name: null,
          image: null,
        }),
      ]);

      expect([a.status, b.status].sort()).toEqual(['email-taken', 'promoted']);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
      const loser = a.status === 'promoted' ? second.id : first.id;
      expect(await prisma.user.findUniqueOrThrow({ where: { id: loser } })).toMatchObject({
        isGuest: true,
      });
    });

    it('a Google promotion that starts after another one committed reports already-registered', async () => {
      const guest = await insertGuest('gg-late');
      const promote = (subject: string) =>
        promoteGuestWithGoogleIdentity({
          userId: guest.id,
          guestId: null,
          email: uniqueEmail(subject),
          googleSubject: `race-google-${tag}-${subject}`,
          name: null,
          image: null,
        });

      expect((await promote('late-1')).status).toBe('promoted');
      expect((await promote('late-2')).status).toBe('already-registered');
      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: false,
        googleSubject: `race-google-${tag}-late-1`,
      });

      await prisma.user.delete({ where: { id: guest.id } });
      expect((await promote('late-3')).status).toBe('expired');
    });

    it('two Google promotions of one guest at once: exactly one promotion commits', async () => {
      const guest = await insertGuest('gg-same');
      const email = uniqueEmail('gg-same');

      const results = await Promise.all([
        promoteGuestWithGoogleIdentity({
          userId: guest.id,
          guestId: null,
          email,
          googleSubject: `race-google-${tag}-3`,
          name: null,
          image: null,
        }),
        promoteGuestWithGoogleIdentity({
          userId: guest.id,
          guestId: null,
          email,
          googleSubject: `race-google-${tag}-4`,
          name: null,
          image: null,
        }),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual([
        'already-registered',
        'promoted',
      ]);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
      expect(
        await prisma.funnelEvent.count({ where: { userId: guest.id, type: 'GUEST_REGISTERED' } })
      ).toBe(1);
    });
  });

  describe('email registration with verification and a guest session', () => {
    it('a verification email failure rolls the promotion back: guest unchanged, no token kept', async () => {
      const guest = await insertGuest('v-fail');
      const email = uniqueEmail('v-fail');
      mail.verificationRequired = true;
      mail.error = new Error('SMTP unavailable');
      await holdGuest(guest.id, guest.createdAt, `funnel-${tag}-vf`);

      const response = await register(email);

      expect(response.status).toBe(503);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: true,
        password: null,
        email: expect.stringContaining('@guest.clickmoji.invalid'),
      });
      expect(await prisma.emailVerificationToken.count({ where: { email } })).toBe(0);
      expect(
        await prisma.funnelEvent.count({ where: { userId: guest.id, type: 'GUEST_REGISTERED' } })
      ).toBe(0);
      expect(await prisma.list.count({ where: { userId: guest.id } })).toBe(5);
    });

    it('a successful promotion with verification stores exactly one usable token and issues no session', async () => {
      const guest = await insertGuest('v-ok');
      const email = uniqueEmail('v-ok');
      mail.verificationRequired = true;
      await holdGuest(guest.id, guest.createdAt);

      const response = await register(email);

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        requiresEmailVerification: true,
        promoted: true,
      });
      const setCookie = response.headers.get('set-cookie') ?? '';
      expect(setCookie).not.toMatch(/next-auth\.session-token=[^;]+;/);
      expect(setCookie).toMatch(/next-auth\.session-token=;.*Max-Age=0/);
      expect(mail.sent).toBe(1);
      expect(await prisma.emailVerificationToken.count({ where: { email } })).toBe(1);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: false,
        emailVerified: null,
      });
    });

    it('a promotion that loses the email race sends no mail and leaves no token', async () => {
      const guest = await insertGuest('v-race');
      const owner = await prisma.user.create({
        data: { email: uniqueEmail('v-race-owner'), password: 'hashed:x', name: 'Owner' },
        select: { id: true, email: true },
      });
      mail.verificationRequired = true;
      await holdGuest(guest.id, guest.createdAt);

      const response = await register(owner.email);

      expect(response.status).toBe(400);
      expect(mail.sent).toBe(0);
      expect(await prisma.emailVerificationToken.count({ where: { email: owner.email } })).toBe(0);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: true,
      });
    });

    it('without verification the ordinary session replaces the guest cookie at once', async () => {
      const guest = await insertGuest('v-off');
      const email = uniqueEmail('v-off');
      mail.verificationRequired = false;
      await holdGuest(guest.id, guest.createdAt);

      const response = await register(email);

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        requiresEmailVerification: false,
        promoted: true,
      });
      expect(response.headers.get('set-cookie')).toMatch(/next-auth\.session-token=[^;]+;/);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({
        isGuest: false,
      });
    });
  });

  describe('stale guest registration', () => {
    it('a signed guest whose row cleanup removed creates no account and clears the cookie', async () => {
      const gone = await insertGuest('stale-gone');
      await prisma.user.delete({ where: { id: gone.id } });
      const email = uniqueEmail('stale-gone');
      await holdGuest(gone.id, gone.createdAt);

      const response = await register(email);

      expect(response.status).toBe(401);
      expect(response.headers.get('set-cookie')).toMatch(/next-auth\.session-token=;.*Max-Age=0/);
      expect(await prisma.user.count({ where: { email } })).toBe(0);
    });
  });
});
