import { NextResponse } from 'next/server';
import type { Locale } from '@/i18n/config';
import { confirmReservedAiCall, enforceAiQuota, type BeforeAiOperation } from '@/lib/ai-quota';
import { getActiveAiQuotaContext, runWithAiQuotaContext } from '@/lib/ai-quota-context';
import { reconcileMonthlyAiBudget } from '@/lib/ai-budget';
import {
  activeImageModelSelection,
  calculateImageOperationCostMicroUsd,
  resolveImagePricingConfig,
  type ResolvedImagePricingConfig,
  runWithAiUsageRecorder,
} from '@/lib/ai-pricing';
import { getServerTranslator } from '@/lib/auth-security';
import { AiCostUnboundedError, type EmojiProvider } from '@/lib/services/emoji-errors';

export type ImageAiCallOptions = {
  provider?: EmojiProvider;
  branded?: boolean;
  prompt?: string;
  maxPromptTokens?: number;
  /** Asked after both reservations, right before the operation; see `confirmReservedAiCall`. */
  beforeOperation?: BeforeAiOperation;
};

/**
 * Validates active image model bounds, reserves monthly monetary budget and daily image unit before
 * executing an image generation operation, then reconciles monthly spend against actual usage or a
 * conservative estimate. Accounting failures propagate so missing settlements never appear valid.
 * Daily image units remain attempt-based (never refunded on failure) per docs/ai.md; only a call
 * refused by `beforeOperation` was no attempt.
 */
export async function runImageAiCall<T>(
  user: { id: string; role: string | null | undefined; isGuest?: boolean },
  locale: Locale,
  operation: () => Promise<T>,
  options?: ImageAiCallOptions
): Promise<T | Response> {
  const reservationUser = {
    id: user.id,
    role: user.role,
    ...(user.isGuest ? { isGuest: true } : {}),
  };
  const now = new Date();
  let pricing: ResolvedImagePricingConfig;
  try {
    pricing = resolveImagePricingConfig({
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
      const t = getServerTranslator(locale);
      return NextResponse.json({ error: t('api.aiQuota.unavailable') }, { status: 503 });
    }
    throw error;
  }

  const { promise } = runWithAiQuotaContext(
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
    },
    async () => {
      const denied = await enforceAiQuota(reservationUser, locale, now);
      if (denied) return denied;

      const ctx = getActiveAiQuotaContext();
      const monthlyReservation = ctx?.monthlyReservation ?? null;
      if (options?.beforeOperation) {
        const refusal = await confirmReservedAiCall(options.beforeOperation, {
          userId: reservationUser.id,
          now,
          monthly: monthlyReservation,
        });
        if (refusal) return refusal;
      }
      // Nothing may wait between that answer and the operation.
      const { recorder, promise: opPromise } = runWithAiUsageRecorder(operation);

      let succeeded = false;
      try {
        const result = await opPromise;
        succeeded = true;
        return result;
      } finally {
        if (monthlyReservation) {
          const actualMicroUsd = calculateImageOperationCostMicroUsd({
            attempts: recorder.imageAttempts,
            succeeded,
            ceilingMicroUsd: monthlyReservation.ceilingMicroUsd,
          });
          await reconcileMonthlyAiBudget({
            monthStart: monthlyReservation.monthStart,
            ceilingMicroUsd: monthlyReservation.ceilingMicroUsd,
            actualMicroUsd,
          });
        }
      }
    }
  );

  return promise;
}
