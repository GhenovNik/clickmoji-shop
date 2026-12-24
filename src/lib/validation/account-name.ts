export const ACCOUNT_NAME_MAX_LENGTH = 80;
export const ACCOUNT_NAME_MESSAGE_VALUES = { max: ACCOUNT_NAME_MAX_LENGTH };

export type AccountNameIssue = 'required' | 'tooLong' | 'controlCharacter';

// Control characters, line and paragraph separators, unpaired surrogates (PostgreSQL cannot store
// them) and the marks that reverse the direction of the text around the name. The joiners inside
// an emoji are not among them.
const FORBIDDEN = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u;
// Only spaces and characters that draw nothing: such a name would look like an empty one.
const INVISIBLE = /^[\p{Z}\p{C}\p{Default_Ignorable_Code_Point}]*$/u;

/** The name to store, or the reason it is refused. The length is counted in code points. */
export function parseAccountName(
  value: string | null
): { name: string } | { issue: AccountNameIssue } {
  const name = value?.trim() ?? '';
  if (!name) return { issue: 'required' };
  if (FORBIDDEN.test(name)) return { issue: 'controlCharacter' };
  if (INVISIBLE.test(name)) return { issue: 'required' };
  if ([...name].length > ACCOUNT_NAME_MAX_LENGTH) return { issue: 'tooLong' };
  return { name };
}
