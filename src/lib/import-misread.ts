import { ONE_QUANTITY, QUANTITY_UNITS } from '@/lib/product-name';

// Numbers in which a recognizer put letters for digits: "5OO g", "l0 pcs", "1/Z cup" (AGE-2096, FR-4).
// They are found so that a person looks at them, and never corrected.

/** 0, 1 and 3: next to a digit these letters are hardly ever anything else. */
const SURE = 'OoОоlIiІі|Зз';
/** 0, 2, 3, 5, 6 and 8: also letters of vitamins, sizes and volts, so these need more evidence. */
const MAYBE = 'QDZzЭэSsбBbВв';
const DIGIT = '\\d¼-¾⅐-⅞';
const NUMBER = new RegExp(
  `(?<![\\p{L}\\d])[${DIGIT}${SURE}${MAYBE}]+(?:[.,/⁄–—x×х-][${DIGIT}${SURE}${MAYBE}]+)*` +
    `(?:\\s*(?<unit>%|${QUANTITY_UNITS})(?!\\p{L})|(?![\\p{L}\\d]))`,
  'giu'
);
const PLAIN = new RegExp(`^${ONE_QUANTITY}(?:[+/–-]${ONE_QUANTITY})*$`, 'iu');
/** Units that follow a number directly; "2 l bottle" and "5l can" have another word there. */
const MEASURE = /^(?:%|г|гр|кг|мг|мл|л|шт|g|gr|kg|mg|ml|l|oz|lbs?|pcs?|uds?)$/iu;
const HAS_DIGIT = new RegExp(`[${DIGIT}]`, 'u');
const HAS_SURE = new RegExp(`[${SURE}]`, 'u');
const HAS_LETTER = new RegExp(`[${SURE}${MAYBE}]`, 'u');
/** "lOO", "Z", "I,5": letters only, and no word such as "oil". */
const ONLY_LETTERS = /^[lI|ЗзOО]+(?:[.,/–-][lI|ЗзOО]+)*$/u;
const AFTER_NUMBER = new RegExp(`[${DIGIT}]\\s+$`, 'u');

export type MisreadNumber = { start: number; end: number; text: string; unit: boolean };

function isMisread(number: string, unit: string, before: string, after: string): boolean {
  if (!HAS_LETTER.test(number)) return false;
  const measured = MEASURE.test(unit);
  // "2l" is two litres and "2|" is read so too, unless a unit follows: "2l kg".
  if (PLAIN.test(number) || /^[^\p{L}|]+\|$/u.test(number)) return measured;
  if (HAS_DIGIT.test(number)) {
    if (HAS_SURE.test(number) || /[.,/⁄]/u.test(number)) return true;
    if (/^\d[вВ]\d$/u.test(number)) return false; // "3 in 1" without spaces, in Russian
    return measured || /^\d.*\p{L}.*\d$/u.test(number); // "1S0", but not "B12" and "12V"
  }
  if (!ONLY_LETTERS.test(number)) return false;
  const lone = number.length === 1;
  if (lone && /[OО]/u.test(number)) return false;
  if (/^[Зз]$/u.test(number)) return !!unit || /^(?:\s|$)/u.test(after);
  if (lone && AFTER_NUMBER.test(before)) return false; // the litres of "2 l"
  if (unit) return true;
  if (lone) return number !== '|' && (!before.trim() || !after.trim()) && !/^\S/u.test(after);
  return /^(?:[lI|З]+[OО]+|[OО]{2})$/u.test(number);
}

/** The misread numbers of a text with their units, in order. */
export function misreadNumbers(text: string): MisreadNumber[] {
  const found: MisreadNumber[] = [];
  for (const match of text.matchAll(NUMBER)) {
    const { unit = '' } = match.groups ?? {};
    const end = match.index + match[0].length;
    const number = (unit ? match[0].slice(0, -unit.length) : match[0]).trim();
    // A unit made of such letters may have been taken for digits: "8 oz", "5 lb".
    const before = text.slice(Math.max(0, match.index - 20), match.index);
    if (!isMisread(number, unit, before, text.slice(end, end + 20))) continue;
    // "1 OOO g" is one number with a gap.
    const gap = /^[OОЗз0]+$/u.test(number)
      ? (before.match(/(?<!\S)\d{1,3}\s+$/u)?.[0].length ?? 0)
      : 0;
    const start = match.index - gap;
    found.push({ start, end, text: text.slice(start, end), unit: !!unit });
  }
  return found;
}
