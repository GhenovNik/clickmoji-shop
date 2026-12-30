import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { Locale } from '@/i18n/config';
import { MonthlyBudgetAccountingError } from '@/lib/ai-budget';
import type { BeforeAiOperation } from '@/lib/ai-quota';
import { runWithAiQuotaContext } from '@/lib/ai-quota-context';
import {
  activeImageModelSelection,
  hasUnknownImageUsage,
  proveImageCallCost,
  resolveImagePricingConfig,
  resolvePersonalImagePricing,
  type ResolvedImagePricingConfig,
  runWithAiUsageRecorder,
} from '@/lib/ai-pricing';
import {
  aiBusyResponse,
  aiDayUsedUpResponse,
  aiUnavailableResponse,
  aiUsedUpResponse,
} from '@/lib/ai-refusal';
import { getServerTranslator } from '@/lib/auth-security';
import {
  endImageCall,
  MAX_PERSONAL_EMOJI_BYTES,
  type PersonalDraft,
  takeImageCall,
  type Taking,
} from '@/lib/image-ai-account';
import {
  AiCostUnboundedError,
  EmojiImageGenerationError,
  type EmojiProvider,
} from '@/lib/services/emoji-errors';

/** The function of a route lives 60 seconds and the place 120, so no call outlives its place. */
const IMAGE_CALL_TIMEOUT_MS = 50_000;
/** A call that has waited longer since its taking is not sent any more. */
const MAX_WAIT_BEFORE_SENDING_MS = 60_000;

export type ImageAiCallOptions<T = unknown> = {
  provider?: EmojiProvider;
  branded?: boolean;
  prompt?: string;
  maxPromptTokens?: number;
  /** Part of the existing image timeout already spent logging in before a pending dispatch. */
  providerLoginMs?: number;
  /** Asked after everything is taken, right before the operation; refuses by an answer or an error. */
  beforeOperation?: BeforeAiOperation;
  /** A personal picture. It has one model and one reservation, by text and by photo. */
  personal?: {
    /** The id of the press: it never pays twice. */
    callId: string;
    /** The lowercase hexadecimal SHA-256 of everything that the press sent. */
    requestDigest: string;
    /** Makes the draft out of the result; it is stored together with the cost. */
    draft: (result: T) => Promise<PersonalDraft>;
  };
};

type Ended<T> =
  | { finished: 'result'; value: T }
  | { finished: 'error'; error: unknown }
  | { finished: 'timeout' };

/**
 * The one door of every paid picture call (AGE-2098). It takes the one place of the whole site, the
 * reservation, the daily unit and the attempt at once, asks the last question, sends one request of at
 * most 50 seconds, and records the end by the id of the call. The steps are in image-ai-account.ts and
 * the rules in docs/ai.md. A refusal before the request is an answer; every failure after it is thrown,
 * so that a caller can tell a call that was not made from one that was.
 */
export async function runImageAiCall<T>(
  user: { id: string; role: string | null | undefined; isGuest?: boolean },
  locale: Locale,
  operation: () => Promise<T>,
  options?: ImageAiCallOptions<T>
): Promise<T | Response> {
  const personal = options?.personal;
  let pricing: ResolvedImagePricingConfig;
  try {
    pricing = personal
      ? resolvePersonalImagePricing()
      : resolveImagePricingConfig({
          ...activeImageModelSelection(options?.provider, options?.branded),
          prompt: options?.prompt,
          maxPromptTokens: options?.maxPromptTokens,
        });
  } catch (error) {
    if (error instanceof AiCostUnboundedError) {
      // Never log raw configured model values or keys; surface localized 503 AI unavailability.
      console.error('Image AI configuration rejected before dispatch:', {
        errorClass: 'unbounded_configuration',
        provider: error.provider,
        env: error.env,
      });
      return aiUnavailableResponse(locale);
    }
    throw error;
  }

  const callId = personal?.callId ?? randomUUID();
  const taking = await takeImageCall({
    callId,
    user,
    reservedMicroUsd: pricing.ceilingMicroUsd,
    requestDigest: personal?.requestDigest,
  });
  if (!taking.taken) return refusalResponse(taking, locale);

  const { takenAt, now } = taking;
  // The refusal stands whatever happens to the account: a failure is logged and the place expires.
  const cancel = () =>
    endImageCall(callId, { state: 'cancelled' }, { unitOf: { userId: user.id, now } }).catch(
      () => {}
    );
  if (options?.beforeOperation) {
    let refusal: Response | void;
    try {
      refusal = await options.beforeOperation();
    } catch (error) {
      await cancel();
      throw error;
    }
    if (refusal) {
      await cancel();
      return refusal;
    }
  }
  if (Date.now() - takenAt > MAX_WAIT_BEFORE_SENDING_MS) {
    await cancel();
    return aiBusyResponse(locale);
  }

  // Nothing may wait between that answer and the operation.
  const controller = new AbortController();
  const timeoutMs = IMAGE_CALL_TIMEOUT_MS - (options?.providerLoginMs ?? 0);
  const { recorder, promise } = runWithAiUsageRecorder(
    () =>
      runWithAiQuotaContext(
        {
          kind: 'image',
          ceilingMicroUsd: pricing.ceilingMicroUsd,
          imageBounds: {
            provider: pricing.provider,
            model: pricing.model,
            maxPromptTokens: pricing.maxPromptTokens,
            maxOutputTokens: pricing.maxOutputTokens,
            candidateCount: pricing.candidateCount,
            size: pricing.size,
            quality: pricing.quality,
            imageSize: pricing.imageSize,
            aspectRatio: pricing.aspectRatio,
            outputCount: pricing.outputCount,
          },
          abortSignal: controller.signal,
          imageSendDeadlineMs: takenAt + MAX_WAIT_BEFORE_SENDING_MS,
        },
        // An error that the operation throws at once must end the call as well.
        async () => operation()
      ).promise
  );
  const ending: Promise<Ended<T>> = promise.then(
    (value) => ({ finished: 'result', value }),
    (error: unknown) => ({ finished: 'error', error })
  );
  let ended = await endWithinTime(ending, controller, timeoutMs);

  let draft: PersonalDraft | undefined;
  if (personal && ended.finished === 'result') {
    try {
      draft = await personal.draft(ended.value);
      if (draft.bytes.length < 1 || draft.bytes.length > MAX_PERSONAL_EMOJI_BYTES) {
        draft = undefined;
        throw new EmojiImageGenerationError('too-large', 'The draft does not fit its table');
      }
    } catch (error) {
      ended = { finished: 'error', error };
    }
  }

  let named = false;
  let unread = false;
  let estimateLogged = false;
  /**
   * The proven cost. Its excess, and a field of the report that we do not read, are named here, once
   * each, so that the codes need no database.
   */
  const prove = (finished: Ended<T>['finished']) => {
    const proven = proveImageCallCost({
      recorder,
      finished,
      inputCeilingMicroUsd: pricing.inputCeilingMicroUsd,
    });
    if (!named && proven.state === 'settled' && proven.costMicroUsd > pricing.ceilingMicroUsd) {
      named = true;
      console.warn('image_call_above_reservation');
    }
    if (!unread && hasUnknownImageUsage(recorder)) {
      unread = true;
      console.warn('image_usage_unknown_field');
    }
    if (proven.state !== 'settled') return proven;
    const { estimatedInput, ...cost } = proven;
    if (estimatedInput && !estimateLogged) {
      estimateLogged = true;
      console.warn('image_call_vertex_input_upper_estimate');
    }
    return cost;
  };
  const cost = prove(ended.finished);
  let recorded: Awaited<ReturnType<typeof endImageCall>>;
  try {
    recorded = await endImageCall(callId, cost.state === 'cancelled' ? cost : { ...cost, draft });
  } catch {
    if (ended.finished === 'timeout') recordLateAnswer(callId, ending, prove);
    // The step has logged its code. A picture whose cost is not written down is not given out.
    throw new MonthlyBudgetAccountingError('reconciliation_db_error');
  }

  if (ended.finished === 'timeout') {
    recordLateAnswer(callId, ending, prove);
    throw new EmojiImageGenerationError('timeout', 'The picture call was ended after its time');
  }
  if (ended.finished === 'error') throw ended.error;
  if (recorded !== 'recorded') {
    throw new EmojiImageGenerationError('late', 'The picture came after the end of its place');
  }
  return ended.value;
}

async function endWithinTime<T>(
  ending: Promise<Ended<T>>,
  controller: AbortController,
  timeoutMs: number
): Promise<Ended<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Ended<T>>((resolve) => {
    timer = setTimeout(() => resolve({ finished: 'timeout' }), timeoutMs);
  });
  try {
    const ended = await Promise.race([ending, timeout]);
    if (ended.finished === 'timeout') controller.abort();
    return ended;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An answer that comes although the call was ended. Its cost is proven, and an excess named, before
 * anything is written. Then the call is ended as unknown, if that could not be written before: so a
 * lower cost lowers nothing and gives no attempt back. Last, only a proven higher cost adds its
 * difference.
 */
function recordLateAnswer(
  callId: string,
  ending: Promise<unknown>,
  prove: (finished: 'timeout') => ReturnType<typeof proveImageCallCost>
) {
  void ending
    .then(async () => {
      const cost = prove('timeout');
      await endImageCall(callId, { state: 'unknown' });
      if (cost.state === 'settled') await endImageCall(callId, cost);
    })
    // The step has logged its code.
    .catch(() => {});
}

function refusalResponse(refusal: Extract<Taking, { taken: false }>, locale: Locale): Response {
  const t = getServerTranslator(locale);
  switch (refusal.reason) {
    case 'busy':
      return aiBusyResponse(locale);
    case 'unavailable':
      return aiUnavailableResponse(locale);
    case 'known':
      return NextResponse.json(
        { error: t('api.aiQuota.unavailable'), code: 'ai_call_known' },
        { status: 409 }
      );
    case 'off':
      return NextResponse.json({ error: t('api.aiQuota.disabled') }, { status: 403 });
    case 'guest':
      return NextResponse.json({ error: t('api.aiQuota.guestDisabled') }, { status: 403 });
    case 'day_used_up':
      return aiDayUsedUpResponse(locale, refusal.resetAt);
    default:
      return aiUsedUpResponse(locale, refusal.reason, refusal.resetAt);
  }
}
