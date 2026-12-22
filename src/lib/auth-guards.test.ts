// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prismaUser = vi.hoisted(() => ({ findUnique: vi.fn() }));
const authMock = vi.hoisted(() => vi.fn());
const recordGuestActivity = vi.hoisted(() => vi.fn());
vi.mock('@/lib/guest-activity', () => ({ recordGuestActivity }));

vi.mock('@/lib/prisma', () => ({ prisma: { user: prismaUser } }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('@/lib/api-messages', () => ({ apiText: async (_locale: unknown, key: string) => key }));

import { requireAdmin, requireUser } from './auth-guards';

const ACCOUNT_CREATED_AT = new Date(Date.UTC(2026, 10, 1));
const SESSION_ISSUED_AT_SEC = Math.floor(Date.UTC(2026, 10, 24, 12) / 1000);

describe('requireUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the session with the DB role for an existing account', async () => {
    authMock.mockResolvedValue({
      sessionIssuedAt: SESSION_ISSUED_AT_SEC,
      user: { id: 'user_current', email: 'ada@example.com', role: 'USER' },
    });
    prismaUser.findUnique.mockResolvedValue({
      id: 'user_current',
      role: 'ADMIN',
      createdAt: ACCOUNT_CREATED_AT,
    });

    const result = await requireUser();

    expect(result).toMatchObject({ session: { user: { id: 'user_current', role: 'ADMIN' } } });
  });

  it('does not fall back to the email when the session id no longer exists', async () => {
    // Deleted account; a re-registered account with the same email exists under a new id.
    authMock.mockResolvedValue({
      sessionIssuedAt: SESSION_ISSUED_AT_SEC,
      user: { id: 'user_old', email: 'ada@example.com', role: 'USER' },
    });
    prismaUser.findUnique.mockImplementation(
      async (args: { where: { id?: string; email?: string } }) =>
        args.where.email ? { id: 'user_new', role: 'USER' } : null
    );

    const result = await requireUser();

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
    expect(prismaUser.findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: 'ada@example.com' } })
    );
  });

  it('answers 401 without a session', async () => {
    authMock.mockResolvedValue(null);

    const result = await requireUser();

    expect((result as Response).status).toBe(401);
    expect(prismaUser.findUnique).not.toHaveBeenCalled();
  });
});

describe('requireAdmin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // AGE-2094: administration is closed unless ADMIN_OWNER_ID names the account. These cases
    // exercise the role and guest rules for the configured owner.
    vi.stubEnv('ADMIN_OWNER_ID', 'account');
  });
  afterEach(() => vi.unstubAllEnvs());

  const session = (role = 'ADMIN', isGuest = false) => ({
    sessionIssuedAt: SESSION_ISSUED_AT_SEC,
    user: { id: 'account', role, isGuest },
  });
  const row = (role = 'ADMIN', isGuest = false) => ({
    id: 'account',
    role,
    isGuest,
    createdAt: ACCOUNT_CREATED_AT,
    guestLastActiveAt: new Date(),
  });

  it('accepts a current admin and returns the database role', async () => {
    authMock.mockResolvedValue(session('USER'));
    prismaUser.findUnique.mockResolvedValue(row());
    expect(await requireAdmin()).toMatchObject({
      session: { user: { id: 'account', role: 'ADMIN', isGuest: false } },
    });
  });

  it.each([null, row('USER'), row('ADMIN', true)])(
    'rejects a deleted, demoted, or guest admin: %s',
    async (dbUser) => {
      authMock.mockResolvedValue(session());
      prismaUser.findUnique.mockResolvedValue(dbUser);
      expect(((await requireAdmin()) as Response).status).toBe(401);
    }
  );

  it('rejects an unauthenticated request', async () => {
    authMock.mockResolvedValue(null);
    expect(((await requireAdmin()) as Response).status).toBe(401);
    expect(prismaUser.findUnique).not.toHaveBeenCalled();
  });

  it('does not grant admin access to a guest session', async () => {
    authMock.mockResolvedValue(session('ADMIN', true));
    prismaUser.findUnique.mockResolvedValue(row('ADMIN', true));
    expect(((await requireAdmin()) as Response).status).toBe(401);
  });
  it('does not record activity for a denied guest', async () => {
    authMock.mockResolvedValue(session('ADMIN', true));
    prismaUser.findUnique.mockResolvedValue({ ...row('ADMIN', true), guestLastActiveAt: null });
    expect(((await requireAdmin()) as Response).status).toBe(401);
    expect(recordGuestActivity).not.toHaveBeenCalled();
  });

  it('fails closed when the database lookup fails', async () => {
    authMock.mockResolvedValue(session());
    prismaUser.findUnique.mockRejectedValue(new Error('database unavailable'));
    expect(((await requireAdmin()) as Response).status).toBe(503);
  });
});

describe('requireAdmin owner check (AGE-2094)', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  const adminSession = (id: string, isGuest = false) => ({
    sessionIssuedAt: SESSION_ISSUED_AT_SEC,
    user: { id, role: 'ADMIN', isGuest },
  });
  const adminRow = (id: string, role = 'ADMIN', isGuest = false) => ({
    id,
    role,
    isGuest,
    createdAt: ACCOUNT_CREATED_AT,
    guestLastActiveAt: new Date(),
  });

  async function refusal(result: unknown) {
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    return { status: response.status, body: await response.json() };
  }

  it('lets the owner in', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', ' owner-id ');
    authMock.mockResolvedValue(adminSession('owner-id'));
    prismaUser.findUnique.mockResolvedValue(adminRow('owner-id'));
    expect(await requireAdmin()).toMatchObject({
      session: { user: { id: 'owner-id', role: 'ADMIN', isGuest: false } },
    });
  });

  it('refuses another non-guest administrator with the not-owner code', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    authMock.mockResolvedValue(adminSession('other-admin'));
    prismaUser.findUnique.mockResolvedValue(adminRow('other-admin'));
    const { status, body } = await refusal(await requireAdmin());
    expect(status).toBe(403);
    expect(body.code).toBe('ADMIN_OWNER_MISMATCH');
    expect(JSON.stringify(body)).not.toContain('owner-id');
  });

  it.each([undefined, '', '   '])(
    'refuses every administrator when ADMIN_OWNER_ID is %j',
    async (value) => {
      if (value === undefined) vi.stubEnv('ADMIN_OWNER_ID', undefined);
      else vi.stubEnv('ADMIN_OWNER_ID', value);
      authMock.mockResolvedValue(adminSession('owner-id'));
      prismaUser.findUnique.mockResolvedValue(adminRow('owner-id'));
      const { status, body } = await refusal(await requireAdmin());
      expect(status).toBe(403);
      expect(body.code).toBe('ADMIN_OWNER_NOT_CONFIGURED');
    }
  );

  it('keeps 401 for a guest or a regular account even when its id is the owner id', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-id');
    authMock.mockResolvedValue(adminSession('owner-id', true));
    prismaUser.findUnique.mockResolvedValue(adminRow('owner-id', 'ADMIN', true));
    const guest = await refusal(await requireAdmin());
    expect(guest).toEqual({ status: 401, body: { error: 'unauthorized' } });

    authMock.mockResolvedValue(adminSession('owner-id'));
    prismaUser.findUnique.mockResolvedValue(adminRow('owner-id', 'USER'));
    const regular = await refusal(await requireAdmin());
    expect(regular).toEqual({ status: 401, body: { error: 'unauthorized' } });
  });

  it('keeps 401 for a non-administrator when ADMIN_OWNER_ID is empty', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', '');
    authMock.mockResolvedValue(adminSession('user-id'));
    prismaUser.findUnique.mockResolvedValue(adminRow('user-id', 'USER'));
    expect(await refusal(await requireAdmin())).toEqual({
      status: 401,
      body: { error: 'unauthorized' },
    });
  });
});
