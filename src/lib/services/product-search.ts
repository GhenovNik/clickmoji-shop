import { Prisma, type PrismaClient } from '@prisma/client';
import type { CatalogLocale } from '@/lib/product-image';
import { namesOf, SPANISH_DICTIONARY, spanishName, TRIMMED_CHARACTERS } from '@/lib/catalog-name';
import {
  exactByWordOrder,
  fold,
  FOLDED_LETTERS,
  FOLDED_TO,
  hintWordsOf,
  productWords,
  sameWordSet,
  wordMatcher,
} from '@/lib/product-words';
import type { CardMatch, CardVariant, ProductCard } from '@/lib/product-card';
import { prisma } from '@/lib/prisma';
import {
  markVariants,
  visibleProductsSql,
  visibleProductsWhere,
  visibleVariantsSql,
  visibleVariantsWhere,
  type ProductScope,
} from '@/lib/product-visibility';

export type ProductSearchResult = ProductCard;

type SearchDb = Pick<PrismaClient, '$queryRaw' | 'product'>;

const SEARCH_LIMIT = 10;
const TERMS_PER_QUERY = 50;
const DICTIONARY = {
  ru: SPANISH_DICTIONARY.map(({ ru }) => ru),
  en: SPANISH_DICTIONARY.map(({ en }) => en),
  es: SPANISH_DICTIONARY.map(({ es }) => es),
};
const CLASS_ORDER: Record<CardMatch, number> = { exact: 0, words: 1, fuzzy: 2 };

// A product (variantId null) or a variant the database found for one term. `named` tells that its
// own name matched the way the search always worked: a substring or pg_trgm similarity.
type Candidate = {
  term: number;
  productId: string;
  variantId: string | null;
  name: string;
  nameEn: string;
  /** The stored Spanish name, not the resolved one. */
  nameEs: string | null;
  primaryName: string;
  productName: string;
  productNameEn: string;
  productNameEs: string | null;
  named: boolean;
  sim_score: number;
  match_priority: number;
};
type RankedCard = Candidate & { match: CardMatch };

const VARIANT_SELECT = {
  id: true,
  name: true,
  nameEn: true,
  nameEs: true,
  imageUrl: true,
  imageTextLocale: true,
  localizedImages: true,
} as const;

const productSelect = (scope: ProductScope) =>
  ({
    ...VARIANT_SELECT,
    isCustom: true,
    category: {
      select: {
        id: true,
        name: true,
        nameEn: true,
        nameEs: true,
        emoji: true,
        isCustom: true,
        imageUrl: true,
      },
    },
    variants: {
      where: visibleVariantsWhere(scope),
      select: { ...VARIANT_SELECT, createdById: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    },
  }) as const satisfies Prisma.ProductSelect;

type CardRow = Prisma.ProductGetPayload<{ select: ReturnType<typeof productSelect> }>;

/** The row of a card as every answer shows it; `createdAt` only orders the variants. */
const cardRow = ({ variants, ...product }: CardRow, scope: ProductScope) => ({
  ...product,
  variants: markVariants(variants, scope.userId).map(
    ({ createdAt: _createdAt, ...variant }) => variant
  ),
});

// Words are letters and digits only (see productWords), so they need no escaping in a pattern.
function wordPattern(word: string): string {
  return ` (${[word, ...hintWordsOf(word).map((hint) => `${hint} `)].join('|')})`;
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
  scope: ProductScope,
  locale: CatalogLocale
): Promise<Candidate[]> {
  const inSpanish = locale === 'es';
  const input = JSON.stringify(
    terms.map(({ text, index }) => ({
      term: index,
      // Spanish is often typed without accents, so its column is compared without marks.
      text: inSpanish ? fold(text) : text,
      patterns: productWords(text).map(wordPattern),
    }))
  );
  const folded = (value: Prisma.Sql) =>
    Prisma.sql`translate(${lowerName(Prisma.sql`normalize(${value}, NFC)`)}, ${FOLDED_LETTERS}, ${FOLDED_TO})`;
  const trimmed = (value: Prisma.Sql) => Prisma.sql`btrim(${value}, ${TRIMMED_CHARACTERS})`;
  // The same rule as `spanishName`: the stored name, else the dictionary's for the exact pair.
  const spanish = (row: string, dictionary: string) =>
    Prisma.sql`coalesce(nullif(${trimmed(Prisma.raw(`${row}."nameEs"`))}, ''), ${Prisma.raw(`${dictionary}.es`)}, '')`;
  const spanishJoin = (row: string, dictionary: string) =>
    Prisma.sql`LEFT JOIN dictionary ${Prisma.raw(dictionary)}
      ON ${Prisma.raw(`${dictionary}.ru`)} = ${trimmed(Prisma.raw(`${row}.name`))}
      AND ${Prisma.raw(`${dictionary}.en`)} = ${trimmed(Prisma.raw(`${row}."nameEn"`))}`;
  const names = (row: string, dictionary: string) => {
    // Trimmed as on the screen: a space before a name must not cost it the place of a prefix match.
    const ru = trimmed(Prisma.raw(`${row}.name`));
    const en = trimmed(Prisma.raw(`${row}."nameEn"`));
    if (inSpanish) {
      // An English fallback is shown as the big name, but it stays an English match here.
      const es = spanish(row, dictionary);
      return Prisma.sql`${folded(es)} AS "primary", ${folded(en)} AS secondary,
        ${folded(ru)} AS tertiary,
        ${folded(es)} AS "primaryLower", ${folded(en)} AS "secondaryLower",
        coalesce(nullif(${es}, ''), nullif(${en}, ''), ${ru}) AS shown`;
    }
    const [own, other] = locale === 'en' ? [en, ru] : [ru, en];
    return Prisma.sql`${own} AS "primary", ${other} AS secondary, NULL::text AS tertiary,
      ${lowerName(own)} AS "primaryLower", ${lowerName(other)} AS "secondaryLower",
      ${own} AS shown`;
  };
  // In PostgreSQL's C locale, [:alnum:] matches ASCII only, so keep Russian and Spanish letters. The
  // typed letters and digits are kept in every locale: none counts "½" as one, and productWords does.
  const typed = [...new Set(terms.flatMap(({ text }) => productWords(text)).join(''))].join('');
  const nonWord = Prisma.sql`'[^[:alnum:]' || CASE WHEN lower('ЁÑ') = 'ёñ' THEN '' ELSE 'а-яёñáéíóúü' END || ${typed} || ']+'`;
  // Must find every typed word productWords finds: both read the folding table of that module.
  const words = (value: Prisma.Sql) =>
    Prisma.sql`' ' || regexp_replace(${folded(value)}, ${nonWord}, ' ', 'g') || ' '`;

  return db.$queryRaw<Candidate[]>`
    WITH dictionary AS (
      SELECT * FROM unnest(${DICTIONARY.ru}::text[], ${DICTIONARY.en}::text[], ${DICTIONARY.es}::text[])
        AS d(ru, en, es)
    ),
    cards AS MATERIALIZED (
      SELECT p.id AS "productId", NULL::text AS "variantId", p.name, p."nameEn", p."nameEs",
        ${names('p', 'pd')}, p.name AS "productName", p."nameEn" AS "productNameEn",
        p."nameEs" AS "productNameEs",
        ${words(Prisma.sql`p.name || ' ' || p."nameEn" || ' ' || ${spanish('p', 'pd')}`)} AS words
      FROM products p
      ${spanishJoin('p', 'pd')}
      WHERE ${visibleProductsSql(scope)}
      UNION ALL
      SELECT p.id, v.id, v.name, v."nameEn", v."nameEs",
        ${names('v', 'vd')}, p.name, p."nameEn", p."nameEs",
        ${words(Prisma.sql`p.name || ' ' || p."nameEn" || ' ' || ${spanish('p', 'pd')}
          || ' ' || v.name || ' ' || v."nameEn" || ' ' || ${spanish('v', 'vd')}`)}
      FROM product_variants v
      INNER JOIN products p ON p.id = v."productId"
      ${spanishJoin('p', 'pd')}
      ${spanishJoin('v', 'vd')}
      WHERE ${visibleProductsSql(scope)} AND ${visibleVariantsSql(scope)}
    ),
    terms AS (
      SELECT * FROM jsonb_to_recordset(${input}::jsonb)
        AS t(term int, text text, patterns text[])
    ),
    found AS (
      SELECT t.term, c."productId", c."variantId", c.name, c."nameEn", c."nameEs",
        c.shown AS "primaryName", c."productName", c."productNameEn", c."productNameEs",
        (
          strpos(c."primaryLower", t.text) > 0 OR strpos(c."secondaryLower", t.text) > 0
          OR similarity(c."primary", t.text) > 0.3 OR similarity(c.secondary, t.text) > 0.3
          OR coalesce(strpos(c.tertiary, t.text) > 0 OR similarity(c.tertiary, t.text) > 0.3, false)
        ) AS named,
        (cardinality(t.patterns) > 0 AND c.words ~ ALL(t.patterns)) AS worded,
        GREATEST(
          similarity(c."primary", t.text),
          similarity(c.secondary, t.text) * 0.9,
          similarity(c.tertiary, t.text) * 0.8
        )::float8 AS sim_score,
        CASE
          WHEN starts_with(c."primaryLower", t.text) THEN 7
          WHEN starts_with(c."secondaryLower", t.text) THEN 6
          WHEN starts_with(c.tertiary, t.text) THEN 5
          WHEN strpos(c."primaryLower", t.text) > 0 THEN 4
          WHEN strpos(c."secondaryLower", t.text) > 0 THEN 3
          WHEN strpos(c.tertiary, t.text) > 0 THEN 2
          ELSE 1
        END AS match_priority
      FROM terms t CROSS JOIN cards c
    )
    SELECT * FROM found WHERE named OR worded
    ORDER BY term, match_priority DESC, sim_score DESC, "primaryName" ASC, "productId", "variantId"
  `;
}

/**
 * Which Spanish names count. `none`: the Russian and English ones only, the ranking before Spanish.
 * `stored`: also the name written on the row, which is a name of the product in any interface.
 * `shown`: also the dictionary's translation, which is what a person reads in the Spanish interface.
 */
type SpanishNames = 'none' | 'stored' | 'shown';

function namesFor(
  entity: { name: string; nameEn: string; nameEs: string | null },
  spanish: SpanishNames
): string[] {
  const es = {
    none: undefined,
    stored: entity.nameEs?.trim(),
    shown: spanishName(namesOf(entity)),
  }[spanish];
  return [entity.name, entity.nameEn, ...(es ? [es] : [])];
}

const productOf = ({ productName, productNameEn, productNameEs }: Candidate) => ({
  name: productName,
  nameEn: productNameEn,
  nameEs: productNameEs,
});

function candidateNameWords(candidate: Candidate, spanish: SpanishNames): string[][] {
  const names = namesFor(candidate, spanish).map(productWords);
  const productNames = candidate.variantId
    ? namesFor(productOf(candidate), spanish).map(productWords)
    : [];
  return [...names, ...names.flatMap((own) => productNames.map((product) => [...product, ...own]))];
}

// `exact` and `words` say which Spanish names may give each class.
type NameRules = { exact: SpanishNames; words: SpanishNames };

function classOf(typed: string[], candidate: Candidate, rules: NameRules): CardMatch | null {
  const sets = candidateNameWords(candidate, rules.exact);
  if (sets.some((set) => sameWordSet(typed, set))) return 'exact';
  const cardWords = [
    ...namesFor(candidate, rules.words),
    ...(candidate.variantId ? namesFor(productOf(candidate), rules.words) : []),
  ].flatMap(productWords);
  if (typed.length > 0 && typed.every((word) => cardWords.some(wordMatcher(word)))) return 'words';
  return candidate.named ? 'fuzzy' : null;
}

/**
 * The cards of one term, best first. In the Spanish interface the translation a person reads is a
 * full name of the card. In Russian and English the former ranking stays as it is; Spanish only
 * adds cards to it or raises one by its stored name. A translation from the dictionary is not shown
 * there, so it gives a card that can be rejected and never an exact one.
 */
function rankCards(term: string, candidates: Candidate[], locale: CatalogLocale): RankedCard[] {
  const typed = [...new Set(productWords(term))];
  if (locale === 'es') return rankBy(typed, candidates, { exact: 'shown', words: 'shown' });

  const former = rankBy(typed, candidates, { exact: 'none', words: 'none' });
  const all = rankBy(typed, candidates, { exact: 'stored', words: 'shown' });
  const key = (card: RankedCard) => card.variantId ?? card.productId;
  const named = new Set(all.filter((card) => card.match === 'exact').map(key));
  const known = new Set(former.map(key));
  return [
    ...former.map((card) => (named.has(key(card)) ? { ...card, match: 'exact' as const } : card)),
    ...all.filter((card) => !known.has(key(card))),
  ].sort((a, b) => CLASS_ORDER[a.match] - CLASS_ORDER[b.match]);
}

/**
 * One translation may name several products ("Pan de centeno"). When nothing but the dictionary makes
 * the exact cards, they are only offered: a translation alone must not forbid a new product.
 */
function withoutSharedTranslation(
  typed: string[],
  cards: RankedCard[],
  rules: NameRules
): RankedCard[] {
  if (rules.exact !== 'shown') return cards;
  const exact = cards.filter((card) => card.match === 'exact');
  const own = (card: RankedCard) =>
    candidateNameWords(card, 'stored').some((set) => sameWordSet(typed, set));
  if (exact.length < 2 || exact.some(own)) return cards;
  return cards.map((card) =>
    card.match === 'exact' ? { ...card, match: 'words' as const } : card
  );
}

/**
 * `candidates` are in the order of the database, which stays the order inside a class. A variant is
 * a card of its own only when it matches better than its product; otherwise every variant of
 * "Apple" would answer "apple".
 */
function rankBy(typed: string[], candidates: Candidate[], rules: NameRules): RankedCard[] {
  const classed = candidates.flatMap((candidate) => {
    const match = classOf(typed, candidate, rules);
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
  const combined = withoutSharedTranslation(typed, [...variants, ...products], rules);
  // Check exact word-set collisions across all candidates before SEARCH_LIMIT (FR-4).
  const winners = exactByWordOrder(
    typed,
    combined.filter((card) => card.match === 'exact'),
    (card) => candidateNameWords(card, rules.exact)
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
 * The rows of the cards by product id, for every query that has only ids: from the search statement
 * or from the caller. Both halves of the rule are asked again, the product here and its variants in
 * `productSelect`, because either may have gone or changed since the ids were read.
 */
async function visibleCardRows(db: SearchDb, scope: ProductScope, ids: string[]) {
  if (ids.length === 0) return new Map<string, ReturnType<typeof cardRow>>();
  const rows = await db.product.findMany({
    where: { id: { in: ids }, ...visibleProductsWhere(scope) },
    select: productSelect(scope),
  });
  return new Map(rows.map((row) => [row.id, cardRow(row, scope)]));
}

const OF_FAMILY = { ofFamily: true } as const;

/** Which of the found products belong to the family. The answer never carries the id of a family. */
async function familyProductIds(
  db: SearchDb,
  familyId: string,
  ids: Set<string>
): Promise<Set<string>> {
  if (ids.size === 0) return new Set();
  const rows = await db.product.findMany({
    where: { id: { in: [...ids] }, familyId },
    select: { id: true },
  });
  return new Set(rows.map((row) => row.id));
}

/**
 * Searches the cards a scope shows for several names at once; the answer keeps the order of
 * `terms`. Any failure rejects the whole call: a caller must never read it as "nothing found".
 */
export async function searchManyProducts({
  terms,
  locale,
  db = prisma,
  excludeProductId,
  ...scope
}: {
  terms: string[];
  locale: CatalogLocale;
  db?: SearchDb;
  /** A product that is left out with its variants before the ranking, so it takes nobody's place. */
  excludeProductId?: string;
} & ProductScope): Promise<ProductCard[][]> {
  const cleaned = terms.map((term) => term.normalize('NFC').toLowerCase().trim());
  const unique = [...new Set(cleaned)].filter(Boolean);
  const rankedByTerm = new Map<string, RankedCard[]>();
  for (let start = 0; start < unique.length; start += TERMS_PER_QUERY) {
    const chunk = unique.slice(start, start + TERMS_PER_QUERY);
    const candidates = await findCandidates(
      db,
      chunk.map((text, index) => ({ text, index })),
      scope,
      locale
    );
    const byTerm = new Map<number, Candidate[]>();
    for (const candidate of candidates) {
      if (candidate.productId === excludeProductId) continue;
      const list = byTerm.get(candidate.term);
      if (list) list.push(candidate);
      else byTerm.set(candidate.term, [candidate]);
    }
    chunk.forEach((text, index) =>
      rankedByTerm.set(text, rankCards(text, byTerm.get(index) ?? [], locale))
    );
  }

  const ids = new Set([...rankedByTerm.values()].flat().map((card) => card.productId));
  const productById = await visibleCardRows(db, scope, [...ids]);
  const ofFamily = scope.familyId ? await familyProductIds(db, scope.familyId, ids) : null;

  return cleaned.map((term) =>
    (rankedByTerm.get(term) ?? []).flatMap((found) => {
      const card = cardOf(productById.get(found.productId), found);
      return card ? [{ ...card, ...(ofFamily?.has(found.productId) && OF_FAMILY) }] : [];
    })
  );
}

/** The card of a found product or variant; null when it is not visible any more since the search. */
function cardOf(
  product: ReturnType<typeof cardRow> | undefined,
  { variantId, match }: Pick<RankedCard, 'variantId' | 'match'>
): ProductCard | null {
  const matchedVariant = product?.variants.find((variant) => variant.id === variantId) ?? null;
  if (!product || (variantId && !matchedVariant)) return null;
  return { ...product, match, matchedVariant };
}

/**
 * What stands in the way of a new name of a variant (AGE-1980, FR-4). The words are compared as in
 * the search above, but every candidate of the statement is looked at: the search hides a variant
 * behind its product and shows ten cards, and a taken name may be behind both.
 *
 * `taken`: a product or a variant of this parent has the name; it is offered and cannot be rejected.
 * `similar`: the best ten of all other cards; the person may say that it is another one.
 *
 * A card that goes between the search and the reading of its row is no proof that the name is free:
 * the question is asked again from the start, and fails when it finds no steady answer.
 */
export async function findVariantNameCards(
  question: VariantNameQuestion
): Promise<VariantNameCards> {
  for (let attempt = 0; attempt < VARIANT_NAME_ATTEMPTS; attempt += 1) {
    const cards = await readVariantNameCards(question);
    if (cards) return cards;
  }
  throw new Error('The cards of a variant name changed during every reading');
}

const VARIANT_NAME_ATTEMPTS = 3;

type VariantNameCards = { taken: ProductCard[]; similar: ProductCard[] };
type VariantNameQuestion = {
  name: string;
  /** `name`: as the interface shows it, so that "grape white" is found for "white". */
  parent: { id: string; name: string };
  /** The variant that is renamed: its present name is not in its own way. */
  variantId?: string;
  locale: CatalogLocale;
  db?: SearchDb;
} & ProductScope;

/** One reading; null when a card that it found is not visible any more. */
async function readVariantNameCards({
  name,
  parent,
  variantId,
  locale,
  db = prisma,
  ...scope
}: VariantNameQuestion): Promise<VariantNameCards | null> {
  const terms = [name, `${parent.name} ${name}`].map((text, index) => ({
    text: text.normalize('NFC').toLowerCase().trim(),
    index,
  }));
  const rules: NameRules = { exact: locale === 'es' ? 'shown' : 'stored', words: 'shown' };
  const candidates = (await findCandidates(db, terms, scope, locale)).filter(
    (candidate) => !variantId || candidate.variantId !== variantId
  );
  const classed = terms.flatMap(({ text, index }) => {
    const typed = [...new Set(productWords(text))];
    const cards = candidates
      .filter((candidate) => candidate.term === index)
      .flatMap((candidate) => {
        const match = classOf(typed, candidate, rules);
        return match ? [{ ...candidate, match }] : [];
      });
    const ofParent = (card: RankedCard) => card.productId === parent.id;
    // A translation shared by several products forbids none of them, but the parent is one product.
    return [
      ...cards.filter(ofParent),
      ...withoutSharedTranslation(
        typed,
        cards.filter((card) => !ofParent(card)),
        rules
      ),
    ];
  });

  const best = new Map<string, RankedCard>();
  for (const card of classed.sort((a, b) => CLASS_ORDER[a.match] - CLASS_ORDER[b.match])) {
    const id = card.variantId ?? card.productId;
    if (!best.has(id)) best.set(id, card);
  }
  const isTaken = (card: RankedCard) =>
    card.match === 'exact' && (!card.variantId || card.productId === parent.id);
  const cards = [...best.values()];
  const taken = cards.filter(isTaken);
  const similar = cards
    .filter((card) => !isTaken(card) && (card.variantId || card.productId !== parent.id))
    .slice(0, SEARCH_LIMIT);

  const wanted = taken.length > 0 ? taken : similar;
  const productIds = wanted.map((card) => card.productId);
  const productById = await visibleCardRows(db, scope, productIds);
  const shown = wanted.flatMap((card) => cardOf(productById.get(card.productId), card) ?? []);
  if (shown.length < wanted.length) return null;
  return taken.length > 0 ? { taken: shown, similar: [] } : { taken: [], similar: shown };
}

/**
 * The only catalogue search (AGE-1979, FR-1): the search box, the hints of the "add product" form
 * and of the import window, and the checks before a paid AI call all use it. It looks at product
 * and variant names in all three languages; a match in the interface language ranks first in its
 * class.
 */
export async function searchProducts({
  term,
  ...options
}: {
  term: string;
  locale: CatalogLocale;
  db?: SearchDb;
} & ProductScope): Promise<ProductCard[]> {
  const [cards] = await searchManyProducts({ terms: [term], ...options });
  return cards;
}

/**
 * Visible products by id, for a card that was not found by its name: one the AI referred to or one
 * the person took from an earlier answer. Ids outside the scope are silently absent.
 */
export async function visibleProductCards({
  ids,
  db = prisma,
  ...scope
}: {
  ids: string[];
  db?: SearchDb;
} & ProductScope): Promise<Map<string, ProductCard>> {
  const rows = await visibleCardRows(db, scope, ids);
  return new Map(
    [...rows].map(([id, row]) => [id, { ...row, match: 'fuzzy', matchedVariant: null }])
  );
}
