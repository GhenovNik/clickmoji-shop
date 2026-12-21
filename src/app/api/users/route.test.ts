// @vitest-environment node
import bcrypt from 'bcryptjs';
import type { CredentialsConfig } from 'next-auth/providers/credentials';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  users: [] as Array<{ id: string; email: string; password?: string; isGuest?: boolean }>,
  create: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: { where: { email: string } }) =>
        db.users.find((user) => user.email === where.email) ?? null,
      create: db.create,
    },
    $queryRaw: async (query: TemplateStringsArray, email: string) =>
      db.users
        .filter((user) => user.email.toLowerCase() === email)
        .slice(0, query.join('').includes('LIMIT 1') ? 1 : 2),
  },
}));
vi.mock('@/lib/auth-guards', () => ({ requireAdmin: async () => ({}) }));
vi.mock('@/lib/email', () => ({ isEmailVerificationRequired: () => false }));

import { POST } from './route';
import { authOptions } from '@/lib/auth';

const password = 'OrdinaryTestPassword123';

function createUser(email: string) {
  return POST(
    new Request('http://localhost/api/users', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    })
  );
}

function authorize(email: string) {
  const config = authOptions.providers.find(({ id }) => id === 'credentials') as CredentialsConfig<{
    email: { label: string };
    password: { label: string };
  }>;
  return (config.options?.authorize ?? config.authorize)({ email, password }, {} as never);
}

beforeEach(() => {
  db.users = [];
  db.create.mockReset().mockImplementation(async ({ data }) => ({ ...data, id: 'new-user' }));
});

describe('admin creation and password sign-in email normalization', () => {
  it('persists a canonical email for a new admin-created account', async () => {
    const response = await createUser('  Shopper@Example.test  ');

    expect(response.status).toBe(200);
    expect(db.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ email: 'shopper@example.test' }) })
    );
  });

  it('rejects administrative creation when a mixed-case legacy address already exists', async () => {
    db.users = [{ id: 'legacy', email: 'Shopper@Example.test' }];

    expect((await createUser('shopper@example.test')).status).toBe(400);
    expect(db.create).not.toHaveBeenCalled();
  });

  it('signs in the sole mixed-case legacy record with its password', async () => {
    db.users = [
      { id: 'legacy', email: 'Shopper@Example.test', password: await bcrypt.hash(password, 4) },
    ];

    expect(await authorize('  SHOPPER@example.test  ')).toMatchObject({ id: 'legacy' });
  });

  it('refuses ambiguous case variants even when one is an exact match', async () => {
    db.users = [
      { id: 'canonical', email: 'shopper@example.test', password: await bcrypt.hash(password, 4) },
      { id: 'legacy', email: 'Shopper@Example.test' },
    ];

    expect(await authorize('shopper@example.test')).toBeNull();
  });
});
