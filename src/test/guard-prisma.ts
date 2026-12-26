import type { PrismaClient } from '@prisma/client';

/** Reject omissions before Prisma serializes the filter. Do not print fixture values. */
function checkFilter(value: unknown, path: string, literal = false): void {
  if (value === undefined) throw new Error(`${path} is undefined`);
  // Several auth doubles start out with an empty string until create returns an id.
  if (!literal && value === '' && /(?:\.id|Id)(?:\.in\[\d+\])?$/.test(path)) {
    throw new Error(`${path} is empty`);
  }
  if (Array.isArray(value)) {
    // `in: []` matches nothing; empty AND/NOT and notIn, on the other hand, can match everything.
    if (!literal && !value.length && (!path.endsWith('.in') || /\.(NOT|not)\b/.test(path))) {
      throw new Error(`${path} is empty`);
    }
    for (let i = 0; i < value.length; i++) checkFilter(value[i], `${path}[${i}]`, literal);
  } else if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const entries = Object.entries(value);
    if (!literal && !entries.length) throw new Error(`${path} is empty`);
    for (const [key, child] of entries) {
      // equals compares a value (including Prisma.DbNull or empty JSON), not another filter.
      // Still check for undefined anywhere in that value.
      checkFilter(child, `${path}.${key}`, literal || key === 'equals');
    }
  }
}

/** Same constructor surface for Playwright, the application singleton and test-created clients. */
export function guardPrisma(Client: typeof PrismaClient): typeof PrismaClient {
  return new Proxy(Client, {
    construct(target, options) {
      const client: PrismaClient = Reflect.construct(target, options);
      const guarded = client.$extends({
        name: 'test-cleanup',
        query: {
          $allModels: {
            $allOperations({ model, operation, args, query }) {
              if (
                operation === 'delete' ||
                operation === 'deleteMany' ||
                operation === 'updateMany'
              ) {
                const path = `Unsafe test ${model}.${operation}: where`;
                if (args.where === null) throw new Error(`${path} is null`);
                checkFilter(args.where, path);
              }
              return query(args);
            },
          },
        },
      });
      // $extends hides $on. Keep the application’s error listener on the original client.
      return Object.create(guarded, { $on: { value: client.$on.bind(client) } });
    },
  });
}
