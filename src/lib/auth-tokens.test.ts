// @vitest-environment node
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const passwordResetToken = { create: vi.fn(), deleteMany: vi.fn(), findFirst: vi.fn() };
  const tx = { $queryRaw: vi.fn(), passwordResetToken };
  return { tx, passwordResetToken };
});

vi.mock('./prisma', () => ({
  prisma: {
    passwordResetToken: db.passwordResetToken,
    $transaction: async (run: (tx: typeof db.tx) => Promise<unknown>) => run(db.tx),
  },
}));

import { consumePasswordResetToken, createPasswordResetToken } from './auth-tokens';

const email = 'shopper@example.test';
const userId = 'shopper-1';

const hash = (data: string) => createHash('sha256').update(data).digest('hex');

beforeEach(() => {
  vi.resetAllMocks();
  db.tx.$queryRaw.mockResolvedValue([{ id: userId }]);
});

describe('password reset token storage contract', () => {
  it('locks the issuing account before storing its bound digest', async () => {
    const token = await createPasswordResetToken(email, userId);

    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(db.passwordResetToken.create).toHaveBeenCalledWith({
      data: {
        email,
        token: hash(JSON.stringify(['password-reset', userId, token])),
        expiresAt: expect.any(Date),
      },
    });
    expect(db.tx.$queryRaw).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('FOR UPDATE')]),
      userId,
      email
    );
    expect(db.tx.$queryRaw).toHaveBeenCalledBefore(db.passwordResetToken.deleteMany);
    expect(db.passwordResetToken.deleteMany).toHaveBeenCalledBefore(db.passwordResetToken.create);
  });

  it('skips token storage when the issuing account no longer matches', async () => {
    db.tx.$queryRaw.mockResolvedValue([]);

    expect(await createPasswordResetToken(email, userId)).toBeNull();
    expect(db.passwordResetToken.deleteMany).not.toHaveBeenCalled();
    expect(db.passwordResetToken.create).not.toHaveBeenCalled();
  });

  it('requires a different bound digest for each account id and never queries the legacy digest', async () => {
    const token = await createPasswordResetToken(email, userId);
    if (token === null) throw new Error('Expected a freshly issued token');
    const storedDigest = db.passwordResetToken.create.mock.calls[0][0].data.token;

    db.passwordResetToken.findFirst.mockResolvedValue(null);
    await consumePasswordResetToken(email, token, userId, db.tx);
    await consumePasswordResetToken(email, token, 'another-account', db.tx);

    const requestedDigests = db.passwordResetToken.findFirst.mock.calls.map(
      ([args]) => args.where.token
    );
    expect(requestedDigests).toEqual([
      storedDigest,
      hash(JSON.stringify(['password-reset', 'another-account', token])),
    ]);
    expect(requestedDigests).not.toContain(hash(token));
    expect(db.passwordResetToken.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a token if the atomic claim finds that it has already been consumed', async () => {
    db.passwordResetToken.findFirst.mockResolvedValue({
      id: 'token-row',
      expiresAt: new Date(Date.now() + 60_000),
    });
    db.passwordResetToken.deleteMany.mockResolvedValue({ count: 0 });

    expect(await consumePasswordResetToken(email, 'test-token', userId, db.tx)).toEqual({
      success: false,
      reason: 'invalid',
    });
  });
});
