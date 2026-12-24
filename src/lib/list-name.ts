/** The longest name of a list, counted as the browser counts `maxLength`. */
export const LIST_NAME_MAX_LENGTH = 100;

/**
 * A name saved before the limit existed, cut to `max` characters with an ellipsis. A character
 * that takes two code units is never cut in half.
 */
export function shortenListName(name: string, max = LIST_NAME_MAX_LENGTH) {
  if (name.length <= max) return name;
  const kept = name.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  return `${kept.trimEnd()}…`;
}
