import { Prisma, type PrismaClient } from '@prisma/client';
import type { CatalogLocale } from '@/lib/product-image';
import {
  exactByWordOrder,
  FOLDED_LETTERS,
  FOLDED_TO,
  productWords,
  sameWordSet,
  synonymsOf,
  wordMatcher,
} from '@/lib/product-words';
import type { CardMatch, CardVariant, ProductCard } from '@/lib/product-card';
import { prisma } from '@/lib/prisma';
import { visibleProductsSql, visibleProductsWhere } from '@/lib/product-visibility';

export type ProductSearchResult = ProductCard;

type SearchDb = Pick<PrismaClient, '$queryRaw' | 'product'>;

const SEARCH_LIMIT = 10;
const TERMS_PER_QUERY = 50;
const CLASS_ORDER: Record<CardMatch, number> = { exact: 0, words: 1, fuzzy: 2 };

// A product (variantId null) or a variant the database found for one term. `named` tells that its
// own name matched the way the search always worked: a substring or pg_trgm similarity.
type Candidate = {
  term: number;
  productId: string;
  variantId: string | null;
  name: string;
  nameEn: string;
  primaryName: string;
  productName: string;
  productNameEn: string;
  named: boolean;
  sim_score: number;
  match_priority: number;
};
type RankedCard = Candidate & { match: CardMatch };

const VARIANT_SELECT = {
  id: true,
  name: true,
  nameEn: true,
  imageUrl: true,
  imageTextLocale: true,
  localizedImages: true,
} as const;

const PRODUCT_SELECT = {
  ...VARIANT_SELECT,
  isCustom: true,
  category: {
    select: { id: true, name: true, nameEn: true, emoji: true, isCustom: true, imageUrl: true },
  },
  variants: { select: VARIANT_SELECT, orderBy: { createdAt: 'asc' } },
} as const satisfies Prisma.ProductSelect;

// Words are letters and digits only (see productWords), so they need no escaping in a pattern.
function wordPattern(word: string): string {
  return ` (${[word, ...synonymsOf(word).map((synonym) => `${synonym} `)].join('|')})`;
}

// PostgreSQL's C locale only lowercases ASCII. The condition is constant for
// the database, so Unicode-aware installations keep their native lower().
function lowerName(value: Prisma.Sql) {
  return Prisma.sql`CASE WHEN lower('ЁÑ') = 'ёñ' THEN lower(${value})
    ELSE translate(lower(${value}),
      'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯÁÉÍÓÚÜÑ',
      'абвгдеёжзийклмнопрстуфхцчшщъыьэюяáéíóúüñ') END`;
}

// Reads a superset of the matches in one statement; `classOf` decides what each one is.
async function findCandidates(
  db: SearchDb,
  terms: { text: string; index: number }[],
  userId: string | null,
  locale: CatalogLocale
): Promise<Candidate[]> {
  const input = JSON.stringify(
    terms.map(({ text, index }) => ({
      term: index,
      text,
      patterns: productWords(text).map(wordPattern),
    }))
  );
  const names = (alias: string) => {
    const [own, other] = locale === 'en' ? ['nameEn', 'name'] : ['name', 'nameEn'];
    const ownCol = Prisma.raw(`${alias}."${own}"`);
    const otherCol = Prisma.raw(`${alias}."${other}"`);
    return Prisma.sql`${ownCol} AS "primary", ${otherCol} AS secondary,
      ${lowerName(ownCol)} AS "primaryLower", ${lowerName(otherCol)} AS "secondaryLower"`;
  };
  // In PostgreSQL's C locale, [:alnum:] matches ASCII only, so keep Russian and Spanish letters.
  const nonWord = Prisma.sql`CASE WHEN lower('ЁÑ') = 'ёñ' THEN '[^[:alnum:]]+' ELSE '[^[:alnum:]а-яёñáéíóúü]+' END`;
  // Must give the same words as productWords: both read the folding table of that module.
  const words = (value: Prisma.Sql) =>
    Prisma.sql`' ' || regexp_replace(
      translate(${lowerName(Prisma.sql`normalize(${value}, NFC)`)}, ${FOLDED_LETTERS}, ${FOLDED_TO}),
      ${nonWord}, ' ', 'g') || ' '`;

  return db.$queryRaw<Candidate[]>`
    WITH cards AS MATERIALIZED (
      SELECT p.id AS "productId", NULL::text AS "variantId", p.name, p."nameEn",
        ${names('p')}, p.name AS "productName", p."nameEn" AS "productNameEn",
        ${words(Prisma.sql`p.name || ' ' || p."nameEn"`)} AS words
      FROM products p
      WHERE ${visibleProductsSql(userId)}
      UNION ALL
      SELECT p.id, v.id, v.name, v."nameEn",
        ${names('v')}, p.name, p."nameEn",
        ${words(Prisma.sql`p.name || ' ' || p."nameEn" || ' ' || v.name || ' ' || v."nameEn"`)}
      FROM product_variants v
      INNER JOIN products p ON p.id = v."productId"
      WHERE ${visibleProductsSql(userId)}
    ),
    terms AS (
      SELECT * FROM jsonb_to_recordset(${input}::jsonb)
        AS t(term int, text text, patterns text[])
    ),
    found AS (
      SELECT t.term, c."productId", c."variantId", c.name, c."nameEn", c."primary" AS "primaryName",
        c."productName", c."productNameEn",
        (
          strpos(c."primaryLower", t.text) > 0 OR strpos(c."secondaryLower", t.text) > 0
          OR similarity(c."primary", t.text) > 0.3 OR similarity(c.secondary, t.text) > 0.3
        ) AS named,
        (cardinality(t.patterns) > 0 AND c.words ~ ALL(t.patterns)) AS worded,
        GREATEST(
          similarity(c."primary", t.text),
          similarity(c.secondary, t.text) * 0.9
        )::float8 AS sim_score,
        CASE
          WHEN starts_with(c."primaryLower", t.text) THEN 6
          WHEN starts_with(c."secondaryLower", t.text) THEN 5
          WHEN strpos(c."primaryLower", t.text) > 0 THEN 4
          WHEN strpos(c."secondaryLower", t.text) > 0 THEN 3
          ELSE 1
        END AS match_priority
      FROM terms t CROSS JOIN cards c
    )
    SELECT * FROM found WHERE named OR worded
    ORDER BY term, match_priority DESC, sim_score DESC, "primaryName" ASC, "productId", "variantId"
  `;
}

function candidateNameWords(candidate: Candidate): string[][] {
  const names = [candidate.name, candidate.nameEn].map(productWords);
  const productNames = candidate.variantId
    ? [candidate.productName, candidate.productNameEn].map(productWords)
    : [];
  return [...names, ...names.flatMap((own) => productNames.map((product) => [...product, ...own]))];
}

function classOf(typed: string[], candidate: Candidate): CardMatch | null {
  const sets = candidateNameWords(candidate);
  if (sets.some((set) => sameWordSet(typed, set))) return 'exact';
  const cardWords = [
    candidate.name,
    candidate.nameEn,
    ...(candidate.variantId ? [candidate.productName, candidate.productNameEn] : []),
  ].flatMap(productWords);
  if (typed.length > 0 && typed.every((word) => cardWords.some(wordMatcher(word)))) return 'words';
  return candidate.named ? 'fuzzy' : null;
}

/**
 * The cards of one term, best first. `candidates` are in the order of the former ranking, which
 * stays the order inside a class. A variant is a card of its own only when it matches better than
 * its product; otherwise every variant of "Apple" would answer "apple".
 */
function rankCards(term: string, candidates: Candidate[]): RankedCard[] {
  const typed = [...new Set(productWords(term))];
  const classed = candidates.flatMap((candidate) => {
    const match = classOf(typed, candidate);
    return match ? [{ ...candidate, match }] : [];
  });
  const productClass = new Map(
    classed.filter((card) => !card.variantId).map((card) => [card.productId, card.match])
  );
  const variants = classed.filter((card) => {
    const own = productClass.get(card.productId);
    return card.variantId && (!own || CLASS_ORDER[card.match] < CLASS_ORDER[own]);
  });
  const withVariant = new Set(variants.map((card) => card.productId));
  const products = classed.filter(
    (card) => !card.variantId && !(card.match === 'fuzzy' && withVariant.has(card.productId))
  );
  const combined = [...variants, ...products];
  // Check exact word-set collisions across all candidates before SEARCH_LIMIT (FR-4).
  const winners = exactByWordOrder(
    typed,
    combined.filter((card) => card.match === 'exact'),
    candidateNameWords
  );
  const ranked = (
    winners
      ? combined.map((card) =>
          card.match === 'exact' && !winners.has(card) ? { ...card, match: 'words' as const } : card
        )
      : combined
  ).sort((a, b) => CLASS_ORDER[a.match] - CLASS_ORDER[b.match]);

  // Variants and word matches must not push out a product the former search returned.
  const formerlyFound = new Set(
    candidates
      .filter((card) => !card.variantId && card.named)
      .slice(0, SEARCH_LIMIT)
      .map((card) => card.productId)
  );
  const shown = new Set(ranked.slice(0, SEARCH_LIMIT).map((card) => card.productId));
  return ranked.filter((card, index) => {
    if (index < SEARCH_LIMIT) return true;
    if (!formerlyFound.has(card.productId) || shown.has(card.productId)) return false;
    shown.add(card.productId);
    return true;
  });
}

/**
 * Searches the cards a user may see for several names at once; the answer keeps the order of
 * `terms`. Any failure rejects the whole call: a caller must never read it as "nothing found".
 */
export async function searchManyProducts({
  terms,
  userId,
  locale,
  db = prisma,
}: {
  terms: string[];
  userId: string | null;
  locale: CatalogLocale;
  db?: SearchDb;
}): Promise<ProductCard[][]> {
  const cleaned = terms.map((term) => term.normalize('NFC').toLowerCase().trim());
  const unique = [...new Set(cleaned)].filter(Boolean);
  const rankedByTerm = new Map<string, RankedCard[]>();
  for (let start = 0; start < unique.length; start += TERMS_PER_QUERY) {
    const chunk = unique.slice(start, start + TERMS_PER_QUERY);
    const candidates = await findCandidates(
      db,
      chunk.map((text, index) => ({ text, index })),
      userId,
      locale
    );
    const byTerm = new Map<number, Candidate[]>();
    for (const candidate of candidates) {
      const list = byTerm.get(candidate.term);
      if (list) list.push(candidate);
      else byTerm.set(candidate.term, [candidate]);
    }
    chunk.forEach((text, index) =>
      rankedByTerm.set(text, rankCards(text, byTerm.get(index) ?? []))
    );
  }

  const ids = new Set([...rankedByTerm.values()].flat().map((card) => card.productId));
  const rows =
    ids.size === 0
      ? []
      : await db.product.findMany({ where: { id: { in: [...ids] } }, select: PRODUCT_SELECT });
  const productById = new Map(rows.map((row) => [row.id, row]));

  return cleaned.map((term) =>
    (rankedByTerm.get(term) ?? []).flatMap(({ productId, variantId, match }) => {
      const product = productById.get(productId);
      if (!product) return [];
      const matchedVariant: CardVariant | null =
        product.variants.find((variant) => variant.id === variantId) ?? null;
      if (variantId && !matchedVariant) return [];
      return [{ ...product, match, matchedVariant }];
    })
  );
}

/**
 * The only catalogue search (AGE-1979, FR-1): the search box, the hints of the "add product" form
 * and of the import window, and the checks before a paid AI call all use it. It looks at product
 * and variant names in both languages; a match in the interface language ranks first in its class.
 */
export async function searchProducts({
  term,
  ...options
}: {
  term: string;
  userId: string | null;
  locale: CatalogLocale;
  db?: SearchDb;
}): Promise<ProductCard[]> {
  const [cards] = await searchManyProducts({ terms: [term], ...options });
  return cards;
}

/**
 * Visible products by id, for a card that was not found by its name: one the AI referred to or one
 * the person took from an earlier answer. Ids the user may not see are silently absent.
 */
export async function visibleProductCards({
  ids,
  userId,
  db = prisma,
}: {
  ids: string[];
  userId: string;
  db?: SearchDb;
}): Promise<Map<string, ProductCard>> {
  if (ids.length === 0) return new Map();
  const rows = await db.product.findMany({
    where: { id: { in: ids }, ...visibleProductsWhere(userId) },
    select: PRODUCT_SELECT,
  });
  return new Map(rows.map((row) => [row.id, { ...row, match: 'fuzzy', matchedVariant: null }]));
}
