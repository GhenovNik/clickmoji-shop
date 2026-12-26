import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../../src/test/playwright-prisma';
import bcrypt from 'bcryptjs';

export const FAMILY_DB_ENV = 'FAMILY_E2E_DATABASE_URL';
export const FAMILY_ON_ORIGIN = 'http://127.0.0.1:3197';
export const FAMILY_OFF_ORIGIN = 'http://127.0.0.1:3198';
export const FAMILY_PASSWORD = 'Password123';

export const familyDatabaseUrl = (value: string | undefined) =>
  disposableDatabaseUrl(FAMILY_DB_ENV, value);

/** Only a disposable database of this machine: the run writes people and a catalogue into it. */
export function disposableDatabaseUrl(variable: string, value: string | undefined): string {
  let url: URL | null = null;
  try {
    url = new URL(value ?? '');
  } catch {
    // Refused below, without the value: it may hold a password.
  }
  if (!url || url.hostname !== '127.0.0.1' || !/^\/[a-z0-9_]+_test$/.test(url.pathname)) {
    throw new Error(`${variable} must name a disposable *_test database on 127.0.0.1`);
  }
  return url.href;
}

type SourceProduct = {
  name: string;
  nameEn: string;
  imageUrl: string | null;
  variants?: { name: string; nameEn: string; imageUrl: string | null }[];
};
type SourceCategory = { name: string; nameEn: string; products: SourceProduct[] };

const invented = (): SourceCategory[] =>
  (
    [
      ['Овощи', 'Vegetables', ['Морковь', 'Carrot'], ['Огурец', 'Cucumber'], ['Лук', 'Onion']],
      ['Фрукты', 'Fruits', ['Яблоко', 'Apple'], ['Банан', 'Banana'], ['Груша', 'Pear']],
      ['Молочные продукты', 'Dairy', ['Молоко', 'Milk'], ['Сыр', 'Cheese'], ['Кефир', 'Kefir']],
    ] as [string, string, ...[string, string][]][]
  ).map(([name, nameEn, ...products]) => ({
    name,
    nameEn,
    products: products.map(([product, productEn]) => ({
      name: product,
      nameEn: productEn,
      imageUrl: null,
      variants:
        productEn === 'Apple'
          ? [{ name: 'Яблоко Гала', nameEn: 'Gala apple', imageUrl: null }]
          : [],
    })),
  }));

/**
 * Fills an empty catalogue once: from the export named in FAMILY_E2E_CATALOGUE (products only), so
 * that the screenshots show the real pictures, or with a few invented products.
 */
export async function ensureCatalogue(db: PrismaClient) {
  if ((await db.category.count()) > 0) return;
  const file = process.env.FAMILY_E2E_CATALOGUE;
  const categories = file
    ? (JSON.parse(readFileSync(file, 'utf8')) as { categories: SourceCategory[] }).categories
    : invented();
  for (const [index, { name, nameEn, products }] of categories.entries()) {
    await db.category.create({
      data: {
        name,
        nameEn,
        emoji: '',
        order: index + 1,
        products: {
          create: products.map((product) => ({
            name: product.name,
            nameEn: product.nameEn,
            emoji: '',
            imageUrl: product.imageUrl,
            isGlobal: true,
            variants: {
              create: (product.variants ?? []).map((variant) => ({
                name: variant.name,
                nameEn: variant.nameEn,
                emoji: '',
                imageUrl: variant.imageUrl,
              })),
            },
          })),
        },
      },
    });
  }
}

export async function createPerson(db: PrismaClient, name: string | null) {
  return db.user.create({
    data: {
      name,
      email: `family-${randomUUID()}@example.test`,
      password: await bcrypt.hash(FAMILY_PASSWORD, 4),
      emailVerified: new Date(),
    },
    select: { id: true, email: true, name: true },
  });
}
