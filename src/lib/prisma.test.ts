import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const originalDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
  vi.resetModules();
  delete process.env.DATABASE_URL;
});

afterEach(() => {
  if (originalDatabaseUrl) {
    process.env.DATABASE_URL = originalDatabaseUrl;
    return;
  }

  delete process.env.DATABASE_URL;
});

describe('prisma module lazy initialization', () => {
  it('imports without DATABASE_URL', async () => {
    await expect(import('./prisma')).resolves.toBeDefined();
  });

  it('throws when prisma is accessed without DATABASE_URL', async () => {
    const { prisma } = await import('./prisma');

    expect(() => prisma.user).toThrow('DATABASE_URL is not set');
  });

  it('writes the call of a failed query, and not an unknown value in its place', async () => {
    const handlers: ((event: { target: unknown; message: string }) => void)[] = [];
    vi.doMock('@prisma/client', () => ({
      PrismaClient: class {
        user = {};
        $on(_event: string, handler: (typeof handlers)[number]) {
          handlers.push(handler);
        }
      },
    }));
    vi.doMock('./prisma-adapter', () => ({ createPrismaPgAdapter: () => ({}) }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The client is kept between reloads of the module.
    const kept = globalThis as { prisma?: unknown };
    delete kept.prisma;
    try {
      const { prisma } = await import('./prisma');
      expect(prisma.user).toBeDefined();
      for (const target of ['user.update', 'k7-'.repeat(15)])
        handlers[0]({ target, message: 'a refused row' });
      expect(log.mock.calls).toEqual([
        ['Prisma error:', { target: 'user.update' }],
        ['Prisma error:', { target: 'unknown' }],
      ]);
    } finally {
      delete kept.prisma;
      log.mockRestore();
      vi.doUnmock('@prisma/client');
      vi.doUnmock('./prisma-adapter');
    }
  });
});
