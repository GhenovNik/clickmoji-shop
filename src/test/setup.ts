import { expect, afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import * as matchers from '@testing-library/jest-dom/matchers';

// Install before a test imports either Prisma or the application singleton. Even a direct
// `new PrismaClient()` in a new test must go through the same check as the fixture helpers.
vi.doMock('@prisma/client', async (original) => {
  const client = await original<typeof import('@prisma/client')>();
  const { guardPrisma } = await import('./guard-prisma');
  return { ...client, PrismaClient: guardPrisma(client.PrismaClient) };
});

expect.extend(matchers);

afterEach(() => {
  cleanup();
});
