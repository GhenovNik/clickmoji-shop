import { PrismaClient as Client } from '@prisma/client';
import { guardPrisma } from './guard-prisma';

// Playwright does not load the Vitest setup file.
export const PrismaClient = guardPrisma(Client);
export type PrismaClient = Client;
