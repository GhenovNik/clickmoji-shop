import { splitProductNameAndNote } from '@/lib/product-name';

// How a pasted shopping list is read (AGE-1979, FR-9). The import route and the hint in the import
// window call the same functions, so both see the same lines, parts and notes.

export type ImportPart = {
  /** The text as typed. */
  text: string;
  /** The product words without a list marker and quantities; what is searched for. */
  name: string;
  note?: string;
};
export type ImportLine = ImportPart & {
  /** At least two parts when the line has separators; only candidates, never a decision. */
  parts: ImportPart[];
};

const LIST_MARKER = /^\s*(?:(?:[-–—*•·▪‣]|\d+[.)])\s+)?(?:\[[ xхXХ✓]?\]\s*)?/u;
// "Milk 2", "Milk x2", "Milk - 2": a bare count at the end, after at least one letter.
const TRAILING_COUNT = /^(.*\p{L}.*?)[\s,]+(?:[-–—x×х*]\s*)?(\d+(?:[.,]\d+)?)\s*$/iu;
const EDGE_PUNCTUATION = /^[\s,;:.–—-]+|[\s,;:–—-]+$/gu;
const HAS_LETTER = /\p{L}/u;

function readPart(typed: string): ImportPart {
  const text = typed.trim();
  const body = text.replace(LIST_MARKER, '');
  const count = body.match(TRAILING_COUNT);
  const { name: cleaned, note } = splitProductNameAndNote(count ? count[1] : body);
  const name = cleaned.replace(EDGE_PUNCTUATION, '');
  const notes = [note, count?.[2]].filter(Boolean).join(', ');
  return { text, name: name || text, ...(notes && { note: notes }) };
}

// Splits on `;` and on a comma that is not between digits, outside brackets.
function splitBySeparators(text: string): string[] {
  const pieces: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const letter = text[index];
    if ('([{'.includes(letter)) depth += 1;
    else if (')]}'.includes(letter)) depth = Math.max(0, depth - 1);
    const separates =
      depth === 0 &&
      (letter === ';' ||
        (letter === ',' &&
          !(/\d/.test(text[index - 1] ?? '') && /\d/.test(text[index + 1] ?? ''))));
    if (separates) {
      pieces.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return [...pieces, text.slice(start)].map((piece) => piece.trim()).filter(Boolean);
}

const namesProduct = (piece: string) =>
  HAS_LETTER.test(splitProductNameAndNote(piece.replace(LIST_MARKER, '')).name);

/** One line as typed: "Kefir 1,5 l" stays one product, "milk, bread 2 pcs" also has two parts. */
export function parseImportLine(typed: string): ImportLine {
  const line = readPart(typed);
  const parts: string[] = [];
  for (const piece of splitBySeparators(line.text.replace(LIST_MARKER, ''))) {
    // "milk, 2 pcs": a piece without a name is a note of the piece before it.
    if (parts.length > 0 && !namesProduct(piece)) parts[parts.length - 1] += `, ${piece}`;
    else parts.push(piece);
  }
  return { ...line, parts: parts.length > 1 ? parts.map(readPart) : [] };
}

/** The lines of a text; a line without a letter (a divider, a page number) is not a product. */
export function parseImportText(text: string): ImportLine[] {
  return text
    .split(/\r\n|\r|\n/)
    .filter((line) => HAS_LETTER.test(line))
    .map(parseImportLine);
}
