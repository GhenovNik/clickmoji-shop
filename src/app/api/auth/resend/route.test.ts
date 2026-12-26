// @vitest-environment node
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
  resendSend: vi.fn(),
  createRecoveryVerificationToken: vi.fn(),
}));

vi.mock('@/lib/auth-tokens', () => ({
  createRecoveryVerificationToken: doubles.createRecoveryVerificationToken,
}));
// The real email.ts runs; it reads these two when it is imported.
vi.hoisted(() => {
  process.env.RESEND_API_KEY = 'fixture';
  process.env.RESEND_FROM_EMAIL = 'sender@example.com';
});
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: doubles.resendSend };
  },
}));
vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return { ...actual, checkRateLimit: async () => ({ allowed: true, remaining: 1, resetAt: 0 }) };
});

const { POST } = await import('./route');

function resend(email: string) {
  return POST(
    new Request('http://localhost/api/auth/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=en' },
      body: JSON.stringify({ email }),
    })
  );
}

beforeEach(() => {
  vi.stubEnv('AUTH_REQUIRE_EMAIL_VERIFICATION', 'true');
  vi.spyOn(console, 'error')
    .mockReset()
    .mockImplementation(() => undefined);
  doubles.resendSend.mockReset().mockResolvedValue({ data: { id: 'email-1' }, error: null });
  doubles.createRecoveryVerificationToken.mockReset().mockResolvedValue({
    email: 'User@example.com',
    token: 'verify-token',
  });
});

describe('POST /api/auth/resend', () => {
  it('asks for a missing email', async () => {
    const response = await resend('');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Email is required' });
  });

  it('sends nothing when verification is switched off', async () => {
    vi.stubEnv('AUTH_REQUIRE_EMAIL_VERIFICATION', 'false');
    const response = await resend('user@example.com');
    expect(response.status).toBe(200);
    expect(doubles.createRecoveryVerificationToken).not.toHaveBeenCalled();
    expect(doubles.resendSend).not.toHaveBeenCalled();
  });

  it('gives one answer whether the account exists or not and whether the email went out', async () => {
    const answers: Record<string, unknown> = {};
    const answer = async () => {
      const response = await resend('user@example.com');
      return { status: response.status, body: await response.json() };
    };
    const logged = () => inspect(vi.mocked(console.error).mock.calls, { depth: 10 });

    answers.sent = await answer();
    expect(doubles.resendSend).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();

    doubles.createRecoveryVerificationToken.mockResolvedValueOnce(null);
    answers.noAccount = await answer();
    expect(doubles.resendSend).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();

    const detail = 'detail User@example.com verify-token';
    doubles.resendSend.mockResolvedValueOnce({
      data: null,
      error: { name: 'validation_error', statusCode: 422, message: detail },
    });
    answers.refused = await answer();
    const refusalLog = logged();

    vi.mocked(console.error).mockClear();
    doubles.resendSend.mockRejectedValueOnce(new TypeError(detail, { cause: detail }));
    answers.threw = await answer();
    const exceptionLog = logged();

    const neutral = {
      status: 200,
      body: { message: 'If the address exists, the email has been sent' },
    };
    expect(answers).toEqual({
      sent: neutral,
      noAccount: neutral,
      refused: neutral,
      threw: neutral,
    });
    expect(refusalLog).toContain('Verification email was not resent');
    expect(refusalLog).toContain('validation_error, 422');
    expect(exceptionLog).toContain('Verification email was not resent');
    expect(exceptionLog).toContain('TypeError');
    for (const log of [refusalLog, exceptionLog]) {
      expect(log).not.toMatch(/user@example\.com/i);
      expect(log).not.toContain('verify-token');
    }
  });

  it('still reports a database failure', async () => {
    doubles.createRecoveryVerificationToken.mockRejectedValue(new Error('database unavailable'));

    const response = await resend('user@example.com');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Could not send the email' });
    expect(doubles.resendSend).not.toHaveBeenCalled();
  });

  it.each([
    ['255 characters', `${'a'.repeat(243)}@example.com`],
    ['a very long hostile string', `!@!.${'!.'.repeat(20_000)}@`],
  ])('answers an address of %s as any invalid one, at once', async (_name, email) => {
    const known = await resend('not-an-address');
    const started = performance.now();
    const response = await resend(email);
    expect(performance.now() - started).toBeLessThan(200);
    expect(response.status).toBe(known.status);
    expect(await response.json()).toEqual(await known.json());
    expect(doubles.createRecoveryVerificationToken).not.toHaveBeenCalled();
    expect(doubles.resendSend).not.toHaveBeenCalled();
  });
});
