import type { ImageCall, ImageCallEnd, Taking } from '@/lib/image-ai-account';

// Stands in for src/lib/image-ai-account.ts in tests without a database. The real one is tested on
// PostgreSQL in src/lib/image-ai-call.integration.test.ts.

/** Takes every call and records nothing. */
export const openImageAccount = {
  MAX_PERSONAL_EMOJI_BYTES: 307_200,
  takeImageCall: async (_call: ImageCall): Promise<Taking> => ({
    taken: true,
    takenAt: Date.now(),
    now: new Date(),
  }),
  endImageCall: async (_callId: string, _end: ImageCallEnd) => 'recorded' as const,
};

/** Keeps only the month and the daily unit, through the `$queryRaw` that the test has faked. */
export function ledgerImageAccount() {
  const open = new Map<string, ImageCall & { now: Date }>();
  return {
    ...openImageAccount,
    async takeImageCall(call: ImageCall): Promise<Taking> {
      const { reserveMonthlyAiBudget, settleMonthlyAiBudget, startOfUtcMonth } =
        await import('@/lib/ai-budget');
      const { aiDailyLimit, reserveAiCall } = await import('@/lib/ai-quota');
      const { user, reservedMicroUsd } = call;
      const now = new Date();
      if (aiDailyLimit(user.role, user.isGuest) === 0) return { taken: false, reason: 'off' };
      try {
        const month = await reserveMonthlyAiBudget({ ceilingMicroUsd: reservedMicroUsd, now });
        if (!month.allowed) {
          if (month.reason === 'exhausted')
            return { taken: false, reason: 'ai_month_used_up', resetAt: month.resetAt };
          return { taken: false, reason: month.reason === 'busy' ? 'busy' : 'unavailable' };
        }
        const day = await reserveAiCall({ userId: user.id, role: user.role, now });
        if (!day.allowed) {
          await settleMonthlyAiBudget({
            monthStart: startOfUtcMonth(now),
            ceilingMicroUsd: reservedMicroUsd,
            actualMicroUsd: BigInt(0),
          });
          return { taken: false, reason: 'day_used_up', resetAt: day.resetAt };
        }
      } catch {
        return { taken: false, reason: 'unavailable' };
      }
      open.set(call.callId, { ...call, now });
      return { taken: true, takenAt: Date.now(), now };
    },
    async endImageCall(callId: string, end: ImageCallEnd) {
      const { settleMonthlyAiBudget, startOfUtcMonth } = await import('@/lib/ai-budget');
      const { now, reservedMicroUsd } = open.get(callId)!;
      await settleMonthlyAiBudget({
        monthStart: startOfUtcMonth(now),
        ceilingMicroUsd: reservedMicroUsd,
        actualMicroUsd:
          end.state === 'settled'
            ? end.costMicroUsd
            : end.state === 'unknown'
              ? reservedMicroUsd
              : BigInt(0),
      });
      open.delete(callId);
      return 'recorded' as const;
    },
  };
}
