import {
  noteFor,
  parseImportLine,
  parseImportText,
  readIngredients,
  type ImportLine,
  type ImportPart,
} from '@/lib/import-lines';
import type { ImportLineChoice } from '@/lib/import-request';
import { cardNames, type ProductCard } from '@/lib/product-card';

// The rows of the import preview (AGE-2096, FR-1..FR-3): what the person has decided about every
// line of the text before anything is sent. The lines are read by import-lines.ts, as on the server.

export type PreviewRow = {
  key: number;
  /** The line of the text the row came from; the rows of a divided line share it. */
  origin: number;
  source: string;
  /** What will be sent: the source until the person edits it. */
  text: string;
  /** The person's own decision, which "Ingredients only" does not change. */
  decided?: 'in' | 'out';
  /** "This is one item" about a line with several names. */
  single?: true;
  /** An existing card the person took for the row. */
  card?: ProductCard;
};

/** A row as it is shown and sent; `line` is null while an edited row names nothing. */
export type ShownRow = PreviewRow & { line: ImportLine | null; out: boolean; check: boolean };

/** The rows of a text. A line that was there before keeps what the person did with it. */
export function previewRows(
  text: string,
  former: PreviewRow[],
  newKey: () => number
): PreviewRow[] {
  const lines = new Map<number, PreviewRow[]>();
  for (const row of former) lines.set(row.origin, [...(lines.get(row.origin) ?? []), row]);
  const kept = new Map<string, PreviewRow[][]>();
  for (const rows of [...lines.values()].reverse()) {
    kept.set(rows[0].source, [...(kept.get(rows[0].source) ?? []), rows]);
  }
  return parseImportText(text).flatMap(({ text: source }, origin) => {
    const rows = kept.get(source)?.pop();
    if (!rows) return [{ key: newKey(), origin, source, text: source }];
    return rows.map((row) => ({ ...row, origin }));
  });
}

export function showRows(rows: PreviewRow[], onlyIngredients: boolean): ShownRow[] {
  // The rules look at the text as it was: an edited heading still stands above its ingredients.
  const sources = new Map(rows.map(({ origin, source }) => [origin, source]));
  const verdicts = readIngredients([...sources.values()].map(parseImportLine));
  const verdictOf = new Map([...sources.keys()].map((origin, index) => [origin, verdicts[index]]));
  return rows.map((row) => {
    const line = parseImportText(row.text).at(0) ?? null;
    const verdict = onlyIngredients && !row.decided ? verdictOf.get(row.origin) : undefined;
    const out = row.decided ? row.decided === 'out' : !!verdict?.out;
    const unclear = !!line && [line, ...line.parts].some((part) => part.unclear);
    return { ...row, line, out, check: !out && (unclear || !!verdict?.check) };
  });
}

/** The products a row stands for until the catalogue has been asked. */
export function rowParts({ line, single, card }: ShownRow): ImportPart[] {
  if (!line) return [];
  return !single && !card && line.parts.length > 1 ? line.parts : [line];
}

/** The note of a row, with the card the person took for it if there is one. */
export const rowNote = (part: ImportPart, card?: ProductCard) =>
  card ? noteFor(part, part.note, cardNames(card)) : part.note;

/** The rows a line with several products becomes; `card` was taken for the part number `part`. */
export function divideRow(
  row: ShownRow,
  newKey: () => number,
  taken?: { part: number; card: ProductCard }
): PreviewRow[] {
  return (row.line?.parts ?? []).map(({ text }, part) => ({
    key: newKey(),
    origin: row.origin,
    source: row.source,
    text,
    decided: 'in',
    ...(taken?.part === part && { card: taken.card }),
  }));
}

/** What the confirmation sends: the rows left in, in their order. */
export function rowsToSend(
  rows: ShownRow[]
): Array<{ text: string; choice?: Omit<ImportLineChoice, 'line'> }> {
  return rows.flatMap(({ line, out, single, card }) => {
    if (out || !line) return [];
    const pick = card && { productId: card.id, variantId: card.matchedVariant?.id ?? null };
    const choice = { ...(single && { single }), ...(pick && { pick }) };
    return [{ text: line.text, ...(Object.keys(choice).length > 0 && { choice }) }];
  });
}
