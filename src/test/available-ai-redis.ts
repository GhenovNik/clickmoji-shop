import { vi } from 'vitest';

// Keep the daily preflight healthy independently of the hourly limiter under test.
// The real preflight is exercised by ai-daily-quota and rate-limit-outage.
vi.mock('@/lib/auth-security', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-security')>()),
  isAiQuotaRedisAvailable: async () => true,
}));
