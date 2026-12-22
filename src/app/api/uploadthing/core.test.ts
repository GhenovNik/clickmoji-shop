// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real productImage middleware and the real requireAdmin; only the session and the user row
// are replaced.
const prismaUser = vi.hoisted(() => ({ findUnique: vi.fn() }));
const authMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/prisma', () => ({ prisma: { user: prismaUser } }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('@/lib/api-messages', () => ({ apiText: async (_locale: unknown, key: string) => key }));

import { ourFileRouter } from './core';

const signIn = (role: string, isGuest = false) =>
  authMock.mockResolvedValue({
    sessionIssuedAt: Math.floor(Date.UTC(2026, 10, 24, 12) / 1000),
    user: { id: 'account', role, isGuest },
  });
const storeRow = (role: string, isGuest = false) =>
  prismaUser.findUnique.mockResolvedValue({
    id: 'account',
    role,
    isGuest,
    createdAt: new Date(Date.UTC(2026, 10, 1)),
    guestLastActiveAt: new Date(),
  });
const authorize = async () =>
  ourFileRouter.productImage.middleware({} as never) as Promise<{ userId: string }>;
const REFUSAL = 'Unauthorized: Admin access required';

describe('productImage upload authorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // AGE-2094: only the ADMIN_OWNER_ID administrator may upload.
    vi.stubEnv('ADMIN_OWNER_ID', 'account');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('allows the owner administrator', async () => {
    signIn('ADMIN');
    storeRow('ADMIN');
    await expect(authorize()).resolves.toEqual({ userId: 'account' });
  });

  it('refuses another administrator and every administrator without an owner', async () => {
    signIn('ADMIN');
    storeRow('ADMIN');
    vi.stubEnv('ADMIN_OWNER_ID', 'owner-account');
    await expect(authorize()).rejects.toThrow(REFUSAL);
    vi.stubEnv('ADMIN_OWNER_ID', '');
    await expect(authorize()).rejects.toThrow(REFUSAL);
  });

  it('refuses a guest whose session and row carry the ADMIN role', async () => {
    signIn('ADMIN', true);
    storeRow('ADMIN', true);
    await expect(authorize()).rejects.toThrow(REFUSAL);
  });

  it('refuses an ordinary user', async () => {
    signIn('USER');
    storeRow('USER');
    await expect(authorize()).rejects.toThrow(REFUSAL);
  });

  it('refuses when the user row cannot be read', async () => {
    signIn('ADMIN');
    prismaUser.findUnique.mockRejectedValue(new Error('database unavailable'));
    await expect(authorize()).rejects.toThrow(REFUSAL);
  });

  it('refuses a request without a session', async () => {
    authMock.mockResolvedValue(null);
    await expect(authorize()).rejects.toThrow(REFUSAL);
  });
});
