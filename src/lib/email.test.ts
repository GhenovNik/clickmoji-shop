// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPasswordResetEmail, buildVerificationEmail } from './email';

// Emails go out in the language of the request that triggered them.

const request = { email: 'user@example.com', token: 'tok123' };

describe('buildVerificationEmail', () => {
  it('writes the confirmation email in English', () => {
    const content = buildVerificationEmail({ ...request, locale: 'en' });

    expect(content.subject).toBe('Confirm your email for ClickMoji');
    expect(content.text).toMatch(/^Confirm your email with this link: http.*\/api\/auth\/verify\?/);
    expect(content.text).toContain('token=tok123');
    expect(content.html).toContain('Welcome to ClickMoji');
    expect(content.html).toContain('>Confirm email</a>');
    expect(content.html).not.toMatch(/[А-Яа-яЁё]/);
  });

  it('writes the confirmation email in Spanish', () => {
    const content = buildVerificationEmail({ ...request, locale: 'es' });

    expect(content.subject).toBe('Confirma tu correo electrónico en ClickMoji');
    expect(content.text).toMatch(/^Confirma tu correo .*: http.*\/api\/auth\/verify\?/);
    expect(content.html).toContain('>Confirmar correo</a>');
    expect(content.html).not.toMatch(/[А-Яа-яЁё]/);
  });

  it('writes the confirmation email in Russian', () => {
    const content = buildVerificationEmail({ ...request, locale: 'ru' });

    expect(content.subject).toBe('Подтвердите email в ClickMoji');
    expect(content.html).toContain('Добро пожаловать в ClickMoji');
  });
});

describe('buildPasswordResetEmail', () => {
  it('writes the reset email in English with the link and its lifetime', () => {
    const content = buildPasswordResetEmail({ ...request, locale: 'en' });

    expect(content.subject).toBe('Reset your ClickMoji password');
    expect(content.text).toMatch(/^Password reset link: http.*\/reset-password\?/);
    expect(content.html).toContain('The link is valid for 1 hour.');
    expect(content.html).toContain('If the button does not work, open this link: http');
    expect(content.html).not.toMatch(/[А-Яа-яЁё]/);
  });

  it('writes the reset email in Russian', () => {
    const content = buildPasswordResetEmail({ ...request, locale: 'ru' });

    expect(content.subject).toBe('Сброс пароля в ClickMoji');
    expect(content.html).toContain('Ссылка действует 1 час.');
  });
});

describe('email sender', () => {
  it.each(['sender@example.com', 'Old Display Name <sender@example.com>'])(
    'uses the public brand with the configured address (%s)',
    async (configuredSender) => {
      const send = vi.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null });
      vi.doMock('resend', () => ({
        Resend: class {
          emails = { send };
        },
      }));
      vi.stubEnv('RESEND_API_KEY', 'fixture');
      vi.stubEnv('RESEND_FROM_EMAIL', configuredSender);
      vi.resetModules();
      try {
        const { sendVerificationEmail } = await import('./email');
        await sendVerificationEmail({ ...request, locale: 'en' });
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ from: 'ClickMoji <sender@example.com>', to: request.email })
        );
      } finally {
        vi.doUnmock('resend');
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    }
  );
});

describe('email rejected by Resend', () => {
  afterEach(() => {
    vi.doUnmock('resend');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // An answer wrapped in this is thrown by the SDK instead of returned.
  class Thrown {
    constructor(readonly value: unknown) {}
  }

  // Resolves to the error the caller sees, or to undefined when the email counts as sent.
  async function failureFor(answer: unknown, kind: 'verification' | 'reset' = 'verification') {
    vi.doMock('resend', () => ({
      Resend: class {
        emails = {
          send: async () => {
            if (answer instanceof Thrown) throw answer.value;
            return answer;
          },
        };
      },
    }));
    vi.stubEnv('RESEND_API_KEY', 'fixture');
    vi.stubEnv('RESEND_FROM_EMAIL', 'sender@example.com');
    vi.resetModules();
    const { sendVerificationEmail, sendPasswordResetEmail } = await import('./email');
    const send = kind === 'verification' ? sendVerificationEmail : sendPasswordResetEmail;
    return send({ ...request, locale: 'en' }).then(
      () => undefined,
      (error: unknown) => error as Error
    );
  }

  const rejection = {
    data: null,
    error: {
      name: 'validation_error',
      statusCode: 422,
      message: `Provider detail: ${request.email} ${request.token}`,
    },
    headers: null,
  };

  it.each(['verification', 'reset'] as const)(
    'throws for the %s email with the error name and status only',
    async (kind) => {
      const error = await failureFor(rejection, kind);
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toBe('Resend did not accept the email (validation_error, 422)');
      expect(error?.cause).toBeUndefined();
    }
  );

  it.each([
    [new TypeError(`fetch ${request.email} ${request.token}`), 'TypeError'],
    [Object.assign(new Error('x'), { name: `Bad ${request.email}` }), 'unknown'],
    [`${request.email} ${request.token}`, 'unknown'],
  ])('replaces an exception of the SDK by its name only (%#)', async (thrown, name) => {
    const error = await failureFor(new Thrown(thrown));
    expect(error?.message).toBe(`Resend request failed (${name})`);
    expect(error?.cause).toBeUndefined();
  });

  it('does not repeat an unexpected error name or status', async () => {
    const error = await failureFor({
      data: null,
      error: { name: `bad ${request.email}`, statusCode: request.token, message: 'x' },
    });
    expect(error?.message).toBe('Resend did not accept the email (unknown, no status)');
  });

  it.each([
    { data: null, error: null },
    { data: {}, error: null },
    { data: { id: '' }, error: null },
    { data: { id: 'email-1' }, error: rejection.error },
  ])('throws without an email id or with an error: %j', async (result) => {
    expect(await failureFor(result)).toBeInstanceOf(Error);
  });
});
