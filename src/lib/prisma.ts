import { type Prisma, PrismaClient } from '@prisma/client';
import { safeTarget } from './log-failure';
import { createPrismaPgAdapter } from './prisma-adapter';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createPrismaClient() {
  const client = new PrismaClient<Prisma.PrismaClientOptions, 'error'>({
    // A product goes out as a whole row in many answers, and they do not say whose it is
    // (AGE-2097). A query that needs `familyId` selects it; a condition on it works as always.
    omit: { product: { familyId: true } },
    adapter: createPrismaPgAdapter(),
    log: [
      { emit: 'event', level: 'error' },
      ...(process.env.NODE_ENV === 'development' ? (['query', 'warn'] as const) : []),
    ],
  });
  // Prisma would print the whole message, and a database error can quote the token of an own photo
  // or the photo (AGE-2111). The route that failed writes the name and the code of the error.
  client.$on('error', ({ target }) =>
    console.error('Prisma error:', { target: safeTarget(target) })
  );
  return client;
}

function getPrismaClient() {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createPrismaClient();
  }

  return globalForPrisma.prisma;
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop, receiver) {
    const client = getPrismaClient();
    const value = Reflect.get(client as object, prop, receiver);
    return typeof value === 'function' ? value.bind(client) : value;
  },
}) as PrismaClient;
