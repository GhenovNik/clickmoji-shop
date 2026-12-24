import {
  chosenLine,
  isBareDetail,
  isWithoutProduct,
  needsLine,
  noteFor,
  parseImportLine,
  parseImportText,
  previewLines,
  readIngredients,
  type ImportLine,
  type ImportPart,
} from '@/lib/import-lines';
import type { ImportLineChoice } from '@/lib/import-request';
import { matchLines } from '@/lib/match-lines';
import { cardId, cardNames, type ProductCard } from '@/lib/product-card';

// The rows of the import preview (AGE-2096, FR-1..FR-3): what the person has decided about every
// line of the text before anything is sent. The lines are read by import-lines.ts, as on the server.

export type LinePart = { text: string; part: number };
export type PreviewRow = {
  key: number;
  /** The line of the text the row came from; the rows of a divided line share it. */
  origin: number;
  source: string;
  /** What will be sent: the source until the person edits it. */
  text: string;
  /** The line and the number of the product in it, when the row cannot be read without its line. */
  of?: LinePart;
  /** The person's own decision, which "Ingredients only" does not change. */
  decided?: 'in' | 'out';
  /** "This is one item" about a line with several names. */
  single?: true;
  /** An existing card the person took for the row. */
  card?: ProductCard;
  /** The text was changed, and nobody can tell whether this decision was about this line. */
  unsure?: true;
};

/** A row as it is shown and sent; `line` is null while an edited row names nothing. */
export type ShownRow = PreviewRow & {
  line: ImportLine | null;
  out: boolean;
  check: boolean;
  /** Only a temperature or a time: left out for good, since the import has no such line. */
  bare: boolean;
  /** A number or a sign without a product: left out until the person edits it. */
  unnamed: boolean;
};

/** What the person did with a line, as one text to compare; empty when nothing. */
function decisionOf(rows: PreviewRow[]): string {
  const [{ source, text, decided, single, card }, ...more] = rows;
  if (more.length === 0 && text === source && !decided && !single && !card) return '';
  return JSON.stringify(
    rows.map((row) => [
      row.text,
      row.decided,
      row.single,
      row.card && [row.card.id, cardId(row.card)],
    ])
  );
}

/** The rows of a text. A line that was there before keeps what the person did with it. */
export function previewRows(
  text: string,
  former: PreviewRow[],
  newKey: () => number
): PreviewRow[] {
  const origins = new Map<number, PreviewRow[]>();
  for (const row of former) {
    const rows = origins.get(row.origin);
    if (rows) rows.push(row);
    else origins.set(row.origin, [row]);
  }
  const before = [...origins.values()];
  const after = previewLines(text);
  const matches = matchLines(
    before.map(([{ source }]) => source),
    after,
    before.map(decisionOf)
  );
  return after.flatMap((source, origin): PreviewRow[] => {
    const { from, unsure } = matches[origin];
    if (from === null) return [{ key: newKey(), origin, source, text: source }];
    return before[from].map((row) => ({ ...row, origin, ...(unsure && { unsure }) }));
  });
}

export function showRows(rows: PreviewRow[], onlyIngredients: boolean): ShownRow[] {
  // The rules look at the text as it was: an edited heading still stands above its ingredients.
  const lines = new Map(
    rows.flatMap(({ origin, source }) => parseImportText(source).map((line) => [origin, line]))
  );
  const verdicts = readIngredients([...lines.values()]);
  const verdictOf = new Map([...lines.keys()].map((origin, index) => [origin, verdicts[index]]));
  return rows.map((row) => {
    const { text, of, card } = row;
    const bare = isBareDetail(row.source);
    const unnamed = !bare && !card && isWithoutProduct(text);
    const line = of
      ? chosenLine(parseImportLine(of.text), of)
      : (parseImportText(text).at(0) ?? null);
    const verdict = onlyIngredients && !row.decided ? verdictOf.get(row.origin) : undefined;
    const out = bare || unnamed || (row.decided ? row.decided === 'out' : !!verdict?.out);
    const unclear = !!line && [line, ...line.parts].some((part) => part.unclear);
    const check = !!row.unsure || unnamed || (!out && (unclear || !!verdict?.check));
    return { ...row, line: bare ? null : line, out, check, bare, unnamed };
  });
}

/** The products a row stands for while the catalogue has no card for the whole line. */
export function rowParts({ line, single, card }: ShownRow): ImportPart[] {
  if (!line) return [];
  return !single && !card && line.parts.length > 1 ? line.parts : [line];
}

/** The note of a row, with the card the person took for it if there is one. */
export const rowNote = (part: ImportPart, card?: ProductCard) =>
  card ? noteFor(part, cardNames(card)) : part.note;

/** The products of a line as lines of their own; one that cannot be read alone keeps its line. */
export const dividedLine = (line: ImportLine): Array<{ text: string; of?: LinePart }> =>
  line.parts.map((one, part) => ({
    text: one.text,
    ...(needsLine(one) && { of: { text: line.text, part } }),
  }));

/** The rows a line with several products becomes; `card` was taken for the part number `part`. */
export function divideRow(
  row: ShownRow,
  newKey: () => number,
  taken?: { part: number; card: ProductCard }
): PreviewRow[] {
  return (row.line ? dividedLine(row.line) : []).map((product, part) => ({
    key: newKey(),
    origin: row.origin,
    source: row.source,
    ...product,
    decided: 'in',
    ...(taken?.part === part && { card: taken.card }),
  }));
}

/** What the confirmation sends: the rows left in, in their order. */
export function rowsToSend(
  rows: ShownRow[]
): Array<{ text: string; choice?: Omit<ImportLineChoice, 'line'> }> {
  return rows.flatMap(({ line, out, single, card, of }) => {
    if (out || !line) return [];
    const pick = card && { productId: card.id, variantId: card.matchedVariant?.id ?? null };
    const choice = {
      ...(of && { part: of.part }),
      ...(single && { single }),
      ...(pick && { pick }),
    };
    return [{ text: of?.text ?? line.text, ...(Object.keys(choice).length > 0 && { choice }) }];
  });
}
