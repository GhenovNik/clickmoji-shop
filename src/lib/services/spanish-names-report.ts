import type { PrismaClient } from '@prisma/client';
import { localizedNamePair, type LocalizedName } from '@/lib/catalog-name';
import { readOnlyTransaction } from '@/lib/services/missing-pictures-report';

// How much of the catalogue has no Spanish name (AGE-2095, FR-10). Only numbers leave this module.

export type SpanishNamesCount = {
  total: number;
  /** The `nameEs` column is empty or blank. */
  blank: number;
  /** Blank, and the dictionary has no translation either: what a Spanish shopper reads instead. */
  shownInEnglish: number;
  shownInRussian: number;
};
export type SpanishNamesReport = Record<
  'products' | 'variants' | 'categories' | 'privateProducts' | 'privateVariants',
  SpanishNamesCount
>;

export function countSpanishNames(rows: LocalizedName[]): SpanishNamesCount {
  // The rule of the interface itself decides, so the report cannot disagree with the screen.
  const shownIn = (language: string) =>
    rows.filter((row) => localizedNamePair(row, 'es').primaryLang === language).length;
  return {
    total: rows.length,
    blank: rows.filter((row) => !row.nameEs?.trim()).length,
    shownInEnglish: shownIn('en'),
    shownInRussian: shownIn('ru'),
  };
}

export function readSpanishNames(db: PrismaClient): Promise<SpanishNamesReport> {
  return readOnlyTransaction(db, async (tx) => {
    const names = { name: true, nameEn: true, nameEs: true } as const;
    const products = await tx.product.findMany({
      where: { familyId: null },
      select: { ...names, isGlobal: true },
    });
    const variants = await tx.productVariant.findMany({
      where: { product: { familyId: null } },
      select: { ...names, createdById: true, product: { select: { isGlobal: true } } },
    });
    const shared = (row: (typeof variants)[number]) => row.product.isGlobal && !row.createdById;
    const categories = await tx.category.findMany({ select: names });
    return {
      products: countSpanishNames(products.filter((row) => row.isGlobal)),
      variants: countSpanishNames(variants.filter(shared)),
      categories: countSpanishNames(categories),
      privateProducts: countSpanishNames(products.filter((row) => !row.isGlobal)),
      privateVariants: countSpanishNames(variants.filter((row) => !shared(row))),
    };
  });
}

const TITLES: Record<keyof SpanishNamesReport, string> = {
  products: 'Shared products',
  variants: 'Variants of shared products',
  categories: 'Categories',
  privateProducts: "Users' own products",
  privateVariants: "Variants of users' own products and users' own variants",
};

export function formatSpanishNames(report: SpanishNamesReport): string {
  const kinds = Object.keys(TITLES) as (keyof SpanishNamesReport)[];
  return [
    '| Rows | Total | Blank Spanish column | Of those, not in the dictionary | Shown in English | Shown in Russian |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...kinds.map((kind) => {
      const { total, blank, shownInEnglish, shownInRussian } = report[kind];
      const uncovered = shownInEnglish + shownInRussian;
      return `| ${[TITLES[kind], total, blank, uncovered, shownInEnglish, shownInRussian].join(' | ')} |`;
    }),
  ].join('\n');
}
