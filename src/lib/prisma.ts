import { type Prisma, PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from './prisma-adapter';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createPrismaClient() {
  return new PrismaClient<Prisma.PrismaClientOptions>({
    // A product goes out as a whole row in many answers, and they do not say whose it is
    // (AGE-2097). A query that needs `familyId` selects it; a condition on it works as always.
    omit: { product: { familyId: true } },
    adapter: createPrismaPgAdapter(),
    log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
  });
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
