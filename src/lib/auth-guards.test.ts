// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  beforeEach(() => vi.clearAllMocks());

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
