// One number as people write it in a list or a recipe: 1 000, 1 1/2, 1/2, 1½, ½, 1,5.
const ONE_NUMBER =
  /(?:(?<!\p{L}-?)[1-9]\d{0,2}(?:[ \u00a0]\d{3})+(?![\d.,/⁄])|\d+\s+\d+\s*[/⁄]\s*\d+|\d+\s*[/⁄]\s*\d+|\d*\s*[¼-¾⅐-⅞]|\d+(?:[.,]\d+)?)/u
    .source;
const ABOUT = /(?:(?:[~≈]|(?<!\p{L})(?:по|около|примерно|about|approx\.?|aprox\.?|unos|unas))\s*)?/u
  .source;
/** A number, a range "2–3" or "2 to 3", a product "2x200", each perhaps with "about" or its Russian or Spanish word before it. */
export const AMOUNT = `${ABOUT}(?<![\\d.,])${ONE_NUMBER}(?:(?:\\s*[-–—x×х*]\\s*|\\s+(?:или|до|to|or|a|o)\\s+)${ONE_NUMBER})?`;
const AMOUNT_WORD = /(?<!\p{L})(?:полтор[аы]|половин[аы]|half(?:\s+an?)?|an?|medi[oa]|un[ao]?)\s+/u
  .source;
const SPOONS =
  /(?:ст|ч|дес)\.?\s*л(?:ож[а-яё]*)?\.?|(?:столов|чайн|десертн)[а-яё]*\s+лож[а-яё]*|лож(?:к[а-яё]*|ек)|ст|tbsps?|tablespoons?|tsps?|teaspoons?|cucharad(?:it)?as?|cd[ai]?t?as?/u
    .source;
export const QUANTITY_UNITS =
  SPOONS +
  /|шт|штук[а-яё]*|литр[а-яё]*|л|мл|миллилитр[а-яё]*|кг|килограмм[а-яё]*|кило|мг|гр|грамм[а-яё]*|г|уп|упаков[а-яё]*|пачк[а-яё]*|пачек|бут[а-яё]*|бутыл[а-яё]*|стакан[а-яё]*|бан(?:к[а-яё]*|ок)|зуб(?:(?:чик|ок|ц)[а-яё]*)?|рул(?:он[а-яё]*)?|щепот[а-яё]*|горст[а-яё]*|пуч(?:ок|к)[а-яё]*|голов(?:к[а-яё]*|ок)|дол(?:ьк[а-яё]*|ек)|ломтик[а-яё]*|кус(?:ок|к|оч)[а-яё]*|вет(?:оч|к)[а-яё]*|пакетик[а-яё]*|десят(?:ок|к)[а-яё]*/u
    .source +
  /|pcs?|pieces?|l|lit(?:er|re)s?|ml|kg|kilos?|mg|g|gr|grams?|oz|ounces?|lbs?|pounds?|cups?|cloves?|pinch(?:es)?|handfuls?|cans?|jars?|bunch(?:es)?|slices?|sprigs?|sticks?|stalks?|packs?|packets?|packages?|bottles?|rolls?|tubs?|tins?|dozen/u
    .source +
  /|uds?|unidad(?:es)?|litros?|gramos?|tazas?|vasos?|dientes?|pizcas?|puñados?|latas?|botes?|manojos?|ramitas?|rebanadas?|lonchas?|rodajas?|paquetes?|botellas?|sobres?|docenas?/u
    .source;
/** Amounts that need no number: "pinch of salt", "half a glass". */
const WHOLE_AMOUNT =
  /(?<!\p{L})(?:щепот(?:ка|ки|ку|очка)|горсть|горстка|пучок|пол-?(?:литр|стакан|кило|банк|пачк|ложк)[а-яё]*|pinch|handful|pizca|puñado|manojo)/u
    .source;
/** A quantity with its unit, or an amount that needs no number. */
export const ONE_QUANTITY = `(?:(?:(?:${AMOUNT}\\s*|${AMOUNT_WORD})(?:%|${QUANTITY_UNITS})|${WHOLE_AMOUNT})(?!\\p{L}))`;
// "200 g + 50 g" and "1 kg / 2 lb" are kept in one piece. A full stop after a unit ends the piece.
const QUANTITY_PATTERN = new RegExp(
  `(?<quantity>${ONE_QUANTITY}(?:\\s*[+/]\\s*${ONE_QUANTITY})*)(?:\\.(?=[\\s,;)]|$))?`,
  'giu'
);

const PARENTHETICAL_PATTERN = /[([{]([^)\]}]+)[)\]}]/g;

function collapse(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Key for comparing a shopper's product word with a catalog name: case and the Cyrillic yo/ye
 * letter do not matter, and quantities, units, numbers and punctuation are dropped, so a name with
 * a volume or a percentage added produces the same key as the bare catalog name.
 */
export function normalizeProductName(value: string): string {
  return collapse(
    value
      .toLocaleLowerCase('ru')
      .replace(/ё/g, 'е')
      .replace(QUANTITY_PATTERN, ' ')
      .replace(PARENTHETICAL_PATTERN, ' ')
      .replace(/\d+(?:[.,]\d+)?/g, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
  );
}

/** The quantities and attributes of a line, kept in the order they were written. */
export function extractProductNote(value: string): string | undefined {
  // A bracketed group is kept whole below, so its quantities are not listed twice.
  const outside = value.replace(PARENTHETICAL_PATTERN, ' ');
  const found = [...outside.matchAll(QUANTITY_PATTERN)].map((match) =>
    collapse(match.groups?.quantity ?? '')
  );
  for (const match of value.matchAll(PARENTHETICAL_PATTERN)) {
    found.push(collapse(match[1]));
  }
  const unique = [...new Set(found.filter(Boolean))];
  return unique.length > 0 ? unique.join(', ') : undefined;
}

/** The shopper's own word(s), cleaned and with the first letter capitalised. */
export function cleanProductName(value: string): string {
  const cleaned = collapse(
    // Brackets first: "1 (400 g) can" is one can.
    value.replace(PARENTHETICAL_PATTERN, ' ').replace(QUANTITY_PATTERN, ' ')
  );
  if (!cleaned) return '';
  return cleaned.charAt(0).toLocaleUpperCase('ru') + cleaned.slice(1);
}

export function splitProductNameAndNote(value: string): { name: string; note?: string } {
  return { name: cleanProductName(value), note: extractProductNote(value) };
}

export function mergeNotes(...notes: Array<string | undefined>): string | undefined {
  const unique = [...new Set(notes.map((note) => note?.trim()).filter(Boolean))];
  return unique.length > 0 ? unique.join(', ') : undefined;
}

/**
 * Keep the prompt catalog under a bounded size: with more entries than the limit, only products
 * sharing a word with the pasted text are sent, best overlap first. Matching on the server still
 * uses the full visible catalog.
 */
export function selectCatalogForPrompt<T extends { name: string; nameEn: string }>(
  products: T[],
  text: string,
  limit = 400
): T[] {
  if (products.length <= limit) return products;

  const tokens = new Set(
    normalizeProductName(text)
      .split(' ')
      .filter((token) => token.length >= 2)
  );

  const scored = products.map((product, index) => {
    const words = normalizeProductName(`${product.name} ${product.nameEn}`).split(' ');
    const score = new Set(words.filter((word) => tokens.has(word))).size;
    return { product, index, score };
  });

  return scored
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.product);
}
