import { useTranslations } from 'next-intl';
import { PHOTO_ISSUES } from '@/lib/avatar-photo-format';
import { ACCOUNT_NAME_MESSAGE_VALUES, type AccountNameIssue } from '@/lib/validation/account-name';
import { PASSWORD_MESSAGE_VALUES, type PasswordIssue } from '@/lib/validation/password';

// Codes the account API sends next to its message. The page keeps the code, not the text, and
// translates it on every render, so an error already on screen follows a language switch.
const SERVER_ERROR_CODES = [
  'UNAUTHORIZED',
  'INVALID_REQUEST',
  'PASSWORD_REQUIRED',
  'INCORRECT_PASSWORD',
  'INCORRECT_CURRENT_PASSWORD',
  'CURRENT_PASSWORD_REQUIRED',
  'CONFIRMATION_REQUIRED',
  'AVATAR_INVALID',
  ...PHOTO_ISSUES,
  'PHOTO_SAVE_FAILED',
  'GUEST_ACCOUNT',
  'GUEST_PROFILE',
  'LAST_ADMIN',
  'OWNER_TRANSFER_REQUIRED',
  'CONCURRENT_CHANGE',
  'NO_LOCAL_PASSWORD',
  'FETCH_FAILED',
  'DELETE_FAILED',
  'PASSWORD_UPDATE_FAILED',
  'PROFILE_UPDATE_FAILED',
] as const;
type ServerErrorCode = (typeof SERVER_ERROR_CODES)[number];
const PASSWORD_ISSUES: readonly PasswordIssue[] = [
  'required',
  'tooShort',
  'tooLong',
  'noLetter',
  'noDigit',
];
const NAME_ISSUES: readonly AccountNameIssue[] = ['required', 'tooLong', 'controlCharacter'];

export type AccountError =
  | { code: ServerErrorCode | 'RATE_LIMITED' | 'PASSWORDS_MISMATCH' | 'LOAD_FAILED' }
  | { code: 'PASSWORD_INVALID'; issue: PasswordIssue }
  | { code: 'NAME_INVALID'; issue: AccountNameIssue };

// The code of a failed response: the one the server sent, 401 and 429 by their status, or the
// fallback for anything else, including a body that is not JSON or a code this page does not know.
export async function readAccountError(
  res: Response,
  fallback: AccountError
): Promise<AccountError> {
  let body: { code?: unknown; issue?: unknown } = {};
  try {
    body = ((await res.json()) ?? {}) as typeof body;
  } catch {
    // Not JSON: decided by the status below.
  }
  const code = body.code;
  if (code === 'PASSWORD_INVALID') {
    const issue = PASSWORD_ISSUES.find((known) => known === body.issue);
    return issue ? { code, issue } : fallback;
  }
  if (code === 'NAME_INVALID') {
    const issue = NAME_ISSUES.find((known) => known === body.issue);
    return issue ? { code, issue } : fallback;
  }
  const known = SERVER_ERROR_CODES.find((value) => value === code);
  if (known) return { code: known };
  if (res.status === 401) return { code: 'UNAUTHORIZED' };
  if (res.status === 429) return { code: 'RATE_LIMITED' };
  return fallback;
}

export function useAccountErrorText() {
  const t = useTranslations('account');
  const tAuth = useTranslations('auth');
  const tApi = useTranslations('api');

  return (error: AccountError): string => {
    switch (error.code) {
      case 'UNAUTHORIZED':
        return tApi('errors.unauthorized');
      case 'INVALID_REQUEST':
        return tApi('errors.invalidRequest');
      case 'RATE_LIMITED':
        return tApi('rateLimited');
      case 'PASSWORD_REQUIRED':
        return tApi('account.passwordRequiredToDelete');
      case 'INCORRECT_PASSWORD':
      case 'INCORRECT_CURRENT_PASSWORD':
        return tApi('account.incorrectCurrentPassword');
      case 'CURRENT_PASSWORD_REQUIRED':
        return t('password.currentRequired');
      case 'CONFIRMATION_REQUIRED':
        return tApi('account.deleteConfirmationRequired', { word: t('delete.phraseWord') });
      case 'AVATAR_INVALID':
        return t('avatar.invalid');
      case 'PHOTO_TYPE':
      case 'PHOTO_ANIMATED':
      case 'PHOTO_FILE_TOO_LARGE':
      case 'PHOTO_TOO_LARGE':
      case 'PHOTO_DIMENSIONS':
      case 'PHOTO_UNREADABLE':
        return t(`avatar.photoIssue.${error.code}`);
      case 'PHOTO_SAVE_FAILED':
        return t('avatar.photoSaveFailed');
      case 'GUEST_ACCOUNT':
        return tApi('account.guestDeleteForbidden');
      case 'GUEST_PROFILE':
        return tApi('account.guestProfileForbidden');
      case 'LAST_ADMIN':
        return tApi('account.lastAdminDeleteForbidden');
      case 'OWNER_TRANSFER_REQUIRED':
        return tApi('errors.ownerTransferRequired');
      case 'CONCURRENT_CHANGE':
        return tApi('account.passwordChangedConcurrently');
      case 'NO_LOCAL_PASSWORD':
        return tApi('account.noLocalPassword');
      case 'FETCH_FAILED':
        return tApi('account.fetchFailed');
      case 'DELETE_FAILED':
        return tApi('account.deleteFailed');
      case 'PASSWORD_UPDATE_FAILED':
        return tApi('account.passwordUpdateFailed');
      case 'PROFILE_UPDATE_FAILED':
        return tApi('account.profileUpdateFailed');
      case 'PASSWORDS_MISMATCH':
        return tAuth('common.passwordsMismatch');
      case 'PASSWORD_INVALID':
        return tAuth(`password.${error.issue}`, PASSWORD_MESSAGE_VALUES);
      case 'NAME_INVALID':
        return t(`edit.nameIssue.${error.issue}`, ACCOUNT_NAME_MESSAGE_VALUES);
      case 'LOAD_FAILED':
        return t('page.loadError');
    }
  };
}
