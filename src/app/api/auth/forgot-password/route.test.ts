// @vitest-environment node
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The answer and the reset email follow the language of the request (NEXT_LOCALE cookie, then
// Accept-Language).

const doubles = vi.hoisted(() => ({
  resendSend: vi.fn(),
  createPasswordResetToken: vi.fn(),
}));

vi.mock('@/lib/auth-tokens', () => ({
  createPasswordResetToken: doubles.createPasswordResetToken,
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

function forgot(email: string, headers: Record<string, string>) {
  return POST(
    new Request('http://localhost/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ email }),
    })
  );
}

beforeEach(() => {
  vi.spyOn(console, 'error')
    .mockReset()
    .mockImplementation(() => undefined);
  doubles.resendSend.mockReset().mockResolvedValue({ data: { id: 'email-1' }, error: null });
  doubles.createPasswordResetToken.mockReset().mockResolvedValue({
    email: 'User@example.com',
    token: 'reset-token',
  });
});

describe('POST /api/auth/forgot-password', () => {
  it('answers a missing email in English', async () => {
    const response = await forgot('', { cookie: 'NEXT_LOCALE=en' });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Email is required' });
  });

  it('answers a missing email in Russian for a Russian browser', async () => {
    const response = await forgot('', { 'accept-language': 'ru-RU,ru;q=0.9' });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Электронная почта обязательна' });
  });

  it('sends the reset email in the language of the request', async () => {
    const response = await forgot('User@Example.com', { cookie: 'NEXT_LOCALE=en' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'If the address exists, the email has been sent',
    });
    expect(doubles.createPasswordResetToken).toHaveBeenCalledWith('user@example.com');
    expect(doubles.resendSend).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'User@example.com',
        subject: 'Reset your ClickMoji password',
        text: expect.stringContaining('token=reset-token'),
      })
    );
  });

  it('preserves the generic answer when issuance cannot confirm the account', async () => {
    doubles.createPasswordResetToken.mockResolvedValue(null);

    const response = await forgot('user@example.com', { cookie: 'NEXT_LOCALE=en' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'If the address exists, the email has been sent',
    });
    expect(doubles.resendSend).not.toHaveBeenCalled();
  });

  it('gives one answer whether the account exists or not and whether the email went out', async () => {
    const answers: Record<string, unknown> = {};
    const answer = async () => {
      const response = await forgot('user@example.com', { cookie: 'NEXT_LOCALE=en' });
      return { status: response.status, body: await response.json() };
    };
    const logged = () => inspect(vi.mocked(console.error).mock.calls, { depth: 10 });

    answers.sent = await answer();
    expect(doubles.resendSend).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();

    doubles.createPasswordResetToken.mockResolvedValueOnce(null);
    answers.noAccount = await answer();
    expect(doubles.resendSend).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();

    const detail = 'detail User@example.com reset-token';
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
    expect(refusalLog).toContain('Password reset email was not sent');
    expect(refusalLog).toContain('validation_error, 422');
    expect(exceptionLog).toContain('Password reset email was not sent');
    expect(exceptionLog).toContain('TypeError');
    for (const log of [refusalLog, exceptionLog]) {
      expect(log).not.toMatch(/user@example\.com/i);
      expect(log).not.toContain('reset-token');
    }
  });

  it('still reports a database failure', async () => {
    doubles.createPasswordResetToken.mockRejectedValue(new Error('database unavailable'));

    const response = await forgot('user@example.com', { cookie: 'NEXT_LOCALE=en' });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Could not send the email' });
    expect(doubles.resendSend).not.toHaveBeenCalled();
  });

  it.each([
    ['255 characters', `${'a'.repeat(243)}@example.com`],
    ['a very long hostile string', `!@!.${'!.'.repeat(20_000)}@`],
  ])('answers an address of %s as any invalid one, at once', async (_name, email) => {
    const known = await forgot('not-an-address', { cookie: 'NEXT_LOCALE=en' });
    const started = performance.now();
    const response = await forgot(email, { cookie: 'NEXT_LOCALE=en' });
    expect(performance.now() - started).toBeLessThan(200);
    expect(response.status).toBe(known.status);
    expect(await response.json()).toEqual(await known.json());
    expect(doubles.createPasswordResetToken).not.toHaveBeenCalled();
    expect(doubles.resendSend).not.toHaveBeenCalled();
  });
});
