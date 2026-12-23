// Which line of a changed text is which line of the former one (AGE-2096, FR-1). Both are read as
// two sequences: as many lines as possible keep their order, and among equal choices the one wins
// whose neighbours above and below are the same. What is left with an equal text has moved.

export type LineMatch = {
  /** The former line, or null for a new one. */
  from: number | null;
  /** Another former line with another decision could be this one, and one of them is gone. */
  unsure: boolean;
};

/** Comparing every line with every other takes this many steps at most. */
const MAX_CELLS = 1_000_000;
// One number holds three scores, the first counts most: lines in order, equal neighbours, decisions
// kept. MAX_CELLS keeps the two smaller ones below their limits, 1000 lines on the shorter side.
const NEIGHBOUR = 1_024;
const LINE = NEIGHBOUR * 4_096;

/** For each line the nearest other text above it: equal lines in a row cannot tell themselves apart. */
function neighbours(lines: string[]): Array<string | undefined> {
  const found: Array<string | undefined> = [];
  lines.forEach((line, index) => {
    found.push(index > 0 && lines[index - 1] !== line ? lines[index - 1] : found[index - 1]);
  });
  return found;
}
const around = (lines: string[]) => ({
  above: neighbours(lines),
  below: neighbours(lines.toReversed()).reverse(),
});

/** `decisions` says what was done with each former line, an empty string when nothing was. */
export function matchLines(before: string[], after: string[], decisions: string[]): LineMatch[] {
  const from: Array<number | null> = after.map(() => null);
  const taken = new Set<number>();
  const take = (old: number, now: number) => {
    from[now] = old;
    taken.add(old);
  };
  const [was, is] = [around(before), around(after)];
  const weight = (old: number, now: number) =>
    LINE +
    (was.above[old] === is.above[now] ? NEIGHBOUR : 0) +
    (was.below[old] === is.below[now] ? NEIGHBOUR : 0) +
    (decisions[old] ? 1 : 0);
  /** The former lines each new line could be just as well. */
  const others = new Map<number, number[]>();

  /** Matches two sequences of line numbers in order; false when they are too long for that. */
  const align = (olds: number[], nows: number[]): boolean => {
    const width = nows.length + 1;
    if (olds.length * nows.length > MAX_CELLS) return false;
    // `ahead[i, j]` is the best score of the lines before i and j, `behind[i, j]` of the rest.
    const ahead = new Float64Array((olds.length + 1) * width);
    const behind = new Float64Array(ahead.length);
    const pair = (i: number, j: number) =>
      before[olds[i]] === after[nows[j]] ? weight(olds[i], nows[j]) : -Infinity;
    for (let i = 1; i <= olds.length; i += 1) {
      for (let j = 1; j < width; j += 1) {
        const at = i * width + j;
        const both = ahead[at - width - 1] + pair(i - 1, j - 1);
        ahead[at] = Math.max(ahead[at - width], ahead[at - 1], both);
      }
    }
    for (let i = olds.length - 1; i >= 0; i -= 1) {
      for (let j = width - 2; j >= 0; j -= 1) {
        const at = i * width + j;
        const both = behind[at + width + 1] + pair(i, j);
        behind[at] = Math.max(behind[at + width], behind[at + 1], both);
      }
    }
    const best = Math.floor(behind[0] / NEIGHBOUR);
    for (let i = 0; i < olds.length; i += 1) {
      for (let j = 0; j < nows.length; j += 1) {
        const at = i * width + j;
        const score = ahead[at] + pair(i, j) + behind[at + width + 1];
        if (Math.floor(score / NEIGHBOUR) !== best) continue;
        const known = others.get(nows[j]);
        if (known) known.push(olds[i]);
        else others.set(nows[j], [olds[i]]);
      }
    }
    for (let i = 0, j = 0; i < olds.length && j < nows.length;) {
      const at = i * width + j;
      if (pair(i, j) + behind[at + width + 1] === behind[at]) take(olds[i++], nows[j++]);
      else if (behind[at + width] === behind[at]) i += 1;
      else j += 1;
    }
    return true;
  };

  /** The lines that are not matched yet, by their text. */
  const left = (lines: string[], isLeft: (index: number) => boolean) => {
    const groups = new Map<string, number[]>();
    lines.forEach((line, index) => {
      if (!isLeft(index)) return;
      const group = groups.get(line);
      if (group) group.push(index);
      else groups.set(line, [index]);
    });
    return groups;
  };
  const range = (start: number, end: number) =>
    Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index);

  const exact = align(range(0, before.length), range(0, after.length));
  if (!exact) {
    // Too long for that: the equal beginning and end are set aside first.
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) {
      take(start, start);
      start += 1;
    }
    let [endBefore, endAfter] = [before.length, after.length];
    while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
      take((endBefore -= 1), (endAfter -= 1));
    }
    align(range(start, endBefore), range(start, endAfter));
  }
  const moved = left(before, (index) => !taken.has(index));
  for (const [text, nows] of left(after, (index) => from[index] === null)) {
    const olds = moved.get(text);
    // Without the comparison the order alone decides, first the lines with a decision.
    if (olds && !align(olds, nows)) {
      const wanted = new Set(
        [...olds.filter((old) => decisions[old]), ...olds.filter((old) => !decisions[old])].slice(
          0,
          nows.length
        )
      );
      olds.filter((old) => wanted.has(old)).forEach((old, index) => take(old, nows[index]));
    }
  }

  const all = left(before, () => true);
  const gone = left(before, (index) => !taken.has(index));
  // In a long text every equal line may be the one that is gone, if that makes a difference.
  const differ = new Set(
    [...gone.keys()].filter((text) => new Set(all.get(text)?.map((old) => decisions[old])).size > 1)
  );
  return from.map((old, now) => ({
    from: old,
    unsure:
      old !== null &&
      differ.has(after[now]) &&
      (!exact || !!others.get(now)?.some((other) => decisions[other] !== decisions[old])),
  }));
}
