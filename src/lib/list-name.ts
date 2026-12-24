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

export type ListNameIssue = 'listNameRequired' | 'listNameTooLong';

/**
 * The one check of a name that arrives in a request. An issue is the key of its text in
 * `api.errors`; every route asks before its first write.
 */
export function checkListName(value: unknown): { name: string } | { issue: ListNameIssue } {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) return { issue: 'listNameRequired' };
  if (name.length > LIST_NAME_MAX_LENGTH) return { issue: 'listNameTooLong' };
  return { name };
}
