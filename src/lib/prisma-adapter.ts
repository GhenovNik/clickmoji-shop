import { PrismaPg } from '@prisma/adapter-pg';
import { OperatorError } from './operator-error';

export function createPrismaPgAdapter(connectionString?: string) {
  const url = connectionString || process.env.DATABASE_URL;

  if (!url) {
    throw new OperatorError('DATABASE_URL is not set');
  }

  return new PrismaPg({ connectionString: url });
}
