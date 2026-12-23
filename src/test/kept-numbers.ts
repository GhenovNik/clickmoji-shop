// The check of AC-11 of AGE-2096 for numbers. It is written apart from the import on purpose: it knows
// nothing of units, names or cards, only what stands where in a text.

/** A number with its signs: "1,5", "2–3", "1 1/2", "20%", "2 |", and a misread "5OO". */
const NUMBER =
  /(?:\p{N}+ (?=\p{N}+[/⁄]))?[\p{L}\p{N}]*\p{N}[\p{L}\p{N}]*(?:[.,/⁄–-](?=\p{N})[\p{L}\p{N}]+)*(?: ?[%|])?/gu;
export const numbersIn = (text: string): string[] => text.toLowerCase().match(NUMBER) ?? [];

/**
 * The numbers of a line that neither the note nor the name has. Both must have theirs in the order of
 * the line and each as often as typed, so "1,5" is not in "5,1" and "2 l 3 l" is not in "3 l 2 l".
 */
function lostBeside(typed: string[], note: string[], name: string[]): string[] {
  if (typed.length === 0) return [];
  const [first, ...rest] = typed;
  const ways = [
    [first, ...lostBeside(rest, note, name)],
    ...(note.includes(first) ? [lostBeside(rest, note.slice(note.indexOf(first) + 1), name)] : []),
    ...(name.includes(first) ? [lostBeside(rest, note, name.slice(name.indexOf(first) + 1))] : []),
  ];
  return ways.reduce((best, one) => (one.length < best.length ? one : best));
}

/** The worst of the names: a person may see the card with any of them. */
export const lostNumbers = (line: string, note: string, names: string[]): string[] =>
  names
    .map((name) => lostBeside(numbersIn(line), numbersIn(note), numbersIn(name)))
    .reduce((worst, one) => (one.length > worst.length ? one : worst), []);

/** The same text with its numbers in the opposite order: "Milk 5,1 l" for "Milk 1,5 l". */
export function rearranged(text: string): string {
  const numbers = text.match(/\d+/g) ?? [];
  return text.replace(/\d+/g, () => numbers.pop() ?? '');
}
