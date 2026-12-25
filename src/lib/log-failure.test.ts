import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { summarizeEmojiGenerationFailure } from './services/emoji-errors';
import { logFailure, safeErrorCode, safeErrorName, safeTarget } from './log-failure';

const token = randomBytes(32).toString('base64url');
const bytes = randomBytes(64);

/** An error whose name and code are set by whoever threw it. */
const thrown = (name: unknown, code: unknown) =>
  Object.defineProperties(new Error('message'), {
    name: { value: name },
    code: { value: code, enumerable: true },
  });
const throwing = (field: string) =>
  Object.defineProperty(new Error('message'), field, {
    get() {
      throw new Error(token);
    },
  });

describe('logFailure (AGE-2111)', () => {
  beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  const logged = (error: unknown) => {
    logFailure('Failed:', error);
    expect(console.error).toHaveBeenCalledTimes(1);
    const [what, details] = vi.mocked(console.error).mock.calls[0];
    expect(what).toBe('Failed:');
    return details;
  };

  it.each([
    ['PrismaClientKnownRequestError', 'P2002'],
    ['PrismaClientConstructorValidationError', undefined],
    ['DriverAdapterError', '23514'],
    ['TypeError', 'ERR_INVALID_ARG_TYPE'],
    ['JWEDecryptionFailed', 'ERR_JWE_DECRYPTION_FAILED'],
    ['Error', 'ECONNREFUSED'],
    ['Error', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
  ])('writes the name %s and the code %s', (name, code) => {
    expect(logged(thrown(name, code))).toEqual({ errorName: name, code });
  });

  it.each([
    ['a token', token],
    ['the address of a photo', `/api/account/photo/${token}`],
    ['a part of a token', token.slice(0, 20) + '-_9'],
    ['the bytes of a photo', bytes],
    ['the bytes as text', bytes.toString('latin1')],
    ['the bytes as capital hex', bytes.toString('hex').toUpperCase()],
    ['a long word', 'A'.repeat(41)],
    ['a second line', 'P2002\nError'],
    ['a trailing line', 'P2002\n'],
    ['an empty text', ''],
    ['a number', 23505],
    ['an object with toString', { toString: () => 'P2002', token }],
    ['a String object', Object('P2002')],
    ['a list', ['P2002']],
    ['null', null],
  ])('does not write %s from a name or a code', (_title, value) => {
    const details = logged(thrown(value, value));
    expect(details).toEqual({ errorName: 'UnknownError', code: 'UnknownCode' });
    expect(inspect(details, { depth: 9 })).not.toContain(token.slice(0, 20));
  });

  it.each([undefined, null, 0, 'text', token, Symbol('a'), () => token, { name: token }])(
    'takes %s for an unknown failure',
    (error) => {
      const details = logged(error) as { errorName: string; code: unknown };
      expect(details).toEqual({ errorName: 'UnknownError', code: undefined });
    }
  );

  it('survives an object that refuses to be read', () => {
    expect(logged(throwing('name'))).toEqual({ errorName: 'UnknownError', code: undefined });
    vi.mocked(console.error).mockClear();
    expect(logged(throwing('code'))).toEqual({ errorName: 'Error', code: 'UnknownCode' });
    vi.mocked(console.error).mockClear();
    const refuse = () => {
      throw new Error(token);
    };
    const proxy = new Proxy({}, { get: refuse, has: refuse, getPrototypeOf: refuse });
    expect(logged(proxy)).toEqual({ errorName: 'UnknownError', code: 'UnknownCode' });
  });

  it('writes the value that it has checked, not a second reading', () => {
    let reads = 0;
    const changing = { get: () => (reads++ ? token : 'P2002') };
    expect(safeErrorCode(Object.defineProperty(new Error('a'), 'code', changing))).toBe('P2002');
    reads = 0;
    const name = { get: () => (reads++ ? token : 'TypeError') };
    expect(safeErrorName(Object.defineProperty(new Error('a'), 'name', name))).toBe('TypeError');
  });

  it('guards the record of a failed picture as well', () => {
    const code = 'MONTHLY_BUDGET_RECONCILIATION_FAILED';
    const summary = (name: string) => summarizeEmojiGenerationFailure(thrown(name, code));
    expect(summary('MonthlyBudgetAccountingError')).toEqual({
      errorClass: 'MonthlyBudgetAccountingError',
    });
    expect(summary(token)).toEqual({ errorClass: 'UnknownError' });
  });

  it('knows the calls that Prisma names, and nothing else', () => {
    for (const target of ['user.update', 'userAvatarPhoto.upsert', '$queryRaw', '$transaction'])
      expect(safeTarget(target)).toBe(target);
    expect(safeTarget('RemoteExecutor')).toBe('RemoteExecutor');
    for (const target of [token, `user.${token}`, bytes, 'user.update()\n', '', undefined, null])
      expect(safeTarget(target)).toBe('unknown');
  });
});
