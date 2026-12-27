import { describe, expect, it } from 'vitest';
import { SUPPORTED_GOOGLE_IMAGE_MODELS } from '@/lib/ai-pricing';
import {
  AiCostUnboundedError,
  EmojiImageGenerationError,
  type EmojiProvider,
  EmojiProviderUnavailableError,
  summarizeEmojiGenerationFailure,
} from './emoji-errors';

// AC-12 of AGE-2098 (FR-17, AGE-2125): only words of our own lists reach a log.
describe('summarizeEmojiGenerationFailure', () => {
  const FOREIGN = 'маркер-4711 https://secret.example/photo';
  type Fields = ConstructorParameters<typeof EmojiProviderUnavailableError>[0];
  const known: Fields = { reason: 'quota', provider: 'gemini', model: 'gemini-nano-banana-2.1' };
  const unavailable = (more: object) => new EmojiProviderUnavailableError({ ...known, ...more });

  it.each(['reason', 'provider', 'model'])('AC-12 a foreign text in %s is `unknown`', (field) => {
    for (const foreign of [
      FOREIGN,
      '',
      'constructor',
      undefined,
      null,
      { toString: () => FOREIGN },
    ]) {
      const summary = summarizeEmojiGenerationFailure(unavailable({ [field]: foreign }));
      expect(summary).toEqual({
        errorClass: 'EmojiProviderUnavailableError',
        ...known,
        [field]: 'unknown',
      });
    }
  });

  it('AC-12 known values are unchanged', () => {
    for (const reason of ['missing-key', 'quota', 'auth']) {
      expect(summarizeEmojiGenerationFailure(unavailable({ reason }))).toMatchObject({ reason });
    }
    for (const model of SUPPORTED_GOOGLE_IMAGE_MODELS) {
      expect(summarizeEmojiGenerationFailure(unavailable({ model }))).toMatchObject({ model });
    }
    expect(summarizeEmojiGenerationFailure(unavailable({ provider: 'gpt-image' }))).toMatchObject({
      provider: 'gpt-image',
    });
  });

  it('AC-12 a foreign provider of an unbounded cost is `unknown` too', () => {
    const summary = (provider: string) =>
      summarizeEmojiGenerationFailure(
        new AiCostUnboundedError({
          provider: provider as EmojiProvider,
          env: FOREIGN,
          message: FOREIGN,
        })
      );
    expect(summary(FOREIGN)).toEqual({
      errorClass: 'unbounded_configuration',
      provider: 'unknown',
    });
    expect(summary('gemini')).toMatchObject({ provider: 'gemini' });
  });

  it('AC-12 no other failure brings its text', () => {
    const error = Object.assign(new Error(FOREIGN), { status: 500, cause: FOREIGN, body: FOREIGN });
    expect(summarizeEmojiGenerationFailure(error)).toEqual({ errorClass: 'Error', status: 500 });
    expect(summarizeEmojiGenerationFailure(FOREIGN)).toEqual({ errorClass: 'Error' });
    expect(summarizeEmojiGenerationFailure(new EmojiImageGenerationError('late', FOREIGN))).toEqual(
      { errorClass: 'late' }
    );
  });
});
