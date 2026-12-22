'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { getProviders, signIn, signOut, useSession } from 'next-auth/react';
import { GOOGLE_LINK_START_FIELD, GOOGLE_LINK_START_VALUE } from '@/lib/google-link-intent';
import { useFormatter, useTranslations } from 'next-intl';
import { Eye, EyeOff, KeyRound, ShieldAlert, Trash2, UserCheck, User } from 'lucide-react';
import {
  getPasswordIssue,
  PASSWORD_MESSAGE_VALUES,
  PASSWORD_MIN_LENGTH,
  type PasswordIssue,
} from '@/lib/validation/password';

type AccountProfile = {
  id: string;
  email: string;
  name: string | null;
  role: 'USER' | 'ADMIN';
  createdAt: string;
  hasPassword: boolean;
  hasGoogle: boolean;
  isGuest: boolean;
  isOnlyAdmin?: boolean;
};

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
  'GUEST_ACCOUNT',
  'LAST_ADMIN',
  'CONCURRENT_CHANGE',
  'NO_LOCAL_PASSWORD',
  'FETCH_FAILED',
  'DELETE_FAILED',
  'PASSWORD_UPDATE_FAILED',
] as const;
type ServerErrorCode = (typeof SERVER_ERROR_CODES)[number];
const PASSWORD_ISSUES: readonly PasswordIssue[] = [
  'required',
  'tooShort',
  'tooLong',
  'noLetter',
  'noDigit',
];

type AccountError =
  | { code: ServerErrorCode | 'RATE_LIMITED' | 'PASSWORDS_MISMATCH' | 'LOAD_FAILED' }
  | { code: 'PASSWORD_INVALID'; issue: PasswordIssue };

// The code of a failed response: the one the server sent, 429 as a rate limit, or the fallback
// for anything else, including a body that is not JSON or a code this page does not know.
async function readAccountError(res: Response, fallback: AccountError): Promise<AccountError> {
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
  const known = SERVER_ERROR_CODES.find((value) => value === code);
  if (known) return { code: known };
  if (res.status === 429) return { code: 'RATE_LIMITED' };
  return fallback;
}

export default function AccountPage() {
  const router = useRouter();
  const { status } = useSession();
  const t = useTranslations('account');
  const tAuth = useTranslations('auth');
  const tCommon = useTranslations('common');
  const tApi = useTranslations('api');
  const format = useFormatter();

  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [profileError, setProfileError] = useState<AccountError | null>(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleResult, setGoogleResult] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [passwordError, setPasswordError] = useState<AccountError | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState('');

  const [deleteInput, setDeleteInput] = useState('');
  const [showDeletePassword, setShowDeletePassword] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<AccountError | null>(null);
  const [accountDeleted, setAccountDeleted] = useState(false);

  const routerRef = useRef(router);
  routerRef.current = router;

  function errorText(error: AccountError): string {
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
      case 'GUEST_ACCOUNT':
        return tApi('account.guestDeleteForbidden');
      case 'LAST_ADMIN':
        return tApi('account.lastAdminDeleteForbidden');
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
      case 'PASSWORDS_MISMATCH':
        return tAuth('common.passwordsMismatch');
      case 'PASSWORD_INVALID':
        return tAuth(`password.${error.issue}`, PASSWORD_MESSAGE_VALUES);
      case 'LOAD_FAILED':
        return t('page.loadError');
    }
  }

  const loadProfile = useCallback(async () => {
    setLoadingProfile(true);
    setProfileError(null);
    try {
      const res = await fetch('/api/account', { cache: 'no-store' });
      if (res.status === 401) {
        routerRef.current.push('/login');
        return;
      }
      if (!res.ok) {
        setProfileError(await readAccountError(res, { code: 'LOAD_FAILED' }));
        return;
      }
      const data = (await res.json()) as { user?: AccountProfile };
      if (!data.user) {
        setProfileError({ code: 'LOAD_FAILED' });
        return;
      }
      setProfile(data.user);
    } catch {
      setProfileError({ code: 'LOAD_FAILED' });
    } finally {
      setLoadingProfile(false);
    }
  }, []);

  useEffect(() => {
    setGoogleResult(new URLSearchParams(window.location.search).get('google'));
    let active = true;
    async function loadProviders() {
      try {
        const providers = await getProviders();
        if (active) setGoogleEnabled(Boolean(providers?.google));
      } catch {
        if (active) setGoogleEnabled(false);
      }
    }
    void loadProviders();
    return () => {
      active = false;
    };
  }, []);

  async function handleGoogleLink() {
    setGoogleResult(null);
    setGoogleLoading(true);
    try {
      await signIn('google', {
        callbackUrl: '/account',
        [GOOGLE_LINK_START_FIELD]: GOOGLE_LINK_START_VALUE,
      });
    } catch {
      setGoogleResult('failed');
    } finally {
      setGoogleLoading(false);
    }
  }

  useEffect(() => {
    if (accountDeleted) return;
    if (status === 'unauthenticated') {
      routerRef.current.push('/login');
      return;
    }
    if (status === 'authenticated') {
      void loadProfile();
    }
  }, [status, accountDeleted, loadProfile]);

  async function handlePasswordSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPasswordError(null);
    setPasswordSuccess('');

    if (!currentPassword) {
      setPasswordError({ code: 'CURRENT_PASSWORD_REQUIRED' });
      return;
    }

    if (newPassword !== confirmPassword) {
      setPasswordError({ code: 'PASSWORDS_MISMATCH' });
      return;
    }

    const issue = getPasswordIssue(newPassword);
    if (issue) {
      setPasswordError({ code: 'PASSWORD_INVALID', issue });
      return;
    }

    setPasswordLoading(true);
    try {
      const res = await fetch('/api/account/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (!res.ok) {
        setPasswordError(await readAccountError(res, { code: 'PASSWORD_UPDATE_FAILED' }));
        return;
      }
      const data = (await res.json()) as { message?: string };

      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordSuccess(data.message || t('password.success'));
    } catch {
      setPasswordError({ code: 'PASSWORD_UPDATE_FAILED' });
    } finally {
      setPasswordLoading(false);
    }
  }

  async function handleDeleteSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile) return;

    setDeleteError(null);
    setDeleteLoading(true);
    try {
      const payload = profile.hasPassword
        ? { password: deleteInput }
        : { confirmation: deleteInput };
      const res = await fetch('/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        setDeleteError(await readAccountError(res, { code: 'DELETE_FAILED' }));
        return;
      }

      setAccountDeleted(true);
      try {
        await signOut({ redirect: false });
      } catch {
        // Proceed to post-delete state even if client signOut call fails.
      }
      router.push('/login?deleted=true');
      router.refresh();
    } catch {
      setDeleteError({ code: 'DELETE_FAILED' });
    } finally {
      setDeleteLoading(false);
    }
  }

  if (accountDeleted) {
    return (
      <div className="py-8 sm:py-12">
        <div className="max-w-xl mx-auto bg-card border border-border rounded-3xl shadow-soft p-6 sm:p-8 space-y-5 text-center">
          <h1 className="text-2xl sm:text-3xl font-bold text-foreground font-heading">
            {t('delete.deletedTitle')}
          </h1>
          <p className="text-sm sm:text-base text-muted-foreground">{t('delete.deletedBody')}</p>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <Link
              href="/"
              className="px-5 py-2.5 rounded-xl bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90 transition-colors"
            >
              {t('delete.toHome')}
            </Link>
            <Link
              href="/login"
              className="px-5 py-2.5 rounded-xl border border-border text-foreground font-semibold text-sm hover:bg-muted transition-colors"
            >
              {t('delete.toLogin')}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'loading' || (status === 'authenticated' && loadingProfile)) {
    return (
      <div className="py-12 text-center text-muted-foreground text-base">{tCommon('loading')}</div>
    );
  }

  if (profileError || !profile) {
    return (
      <div className="py-8 sm:py-12">
        <div className="max-w-xl mx-auto bg-card border border-border rounded-3xl shadow-soft p-6 sm:p-8 space-y-4 text-center">
          <p className="text-sm sm:text-base text-red-600">
            {errorText(profileError ?? { code: 'LOAD_FAILED' })}
          </p>
          <div className="flex justify-center gap-3">
            <button
              type="button"
              onClick={() => void loadProfile()}
              className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors"
            >
              {tCommon('edit')}
            </button>
            <Link
              href="/"
              className="px-4 py-2 rounded-xl border border-border text-sm font-semibold text-foreground hover:bg-muted transition-colors"
            >
              {t('page.backHome')}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const createdDate = format.dateTime(new Date(profile.createdAt), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  const phraseWord = t('delete.phraseWord');

  return (
    <div className="py-6 sm:py-10">
      <div className="max-w-2xl mx-auto space-y-6">
        <div>
          <Link
            href="/"
            className="inline-flex items-center gap-2 text-primary hover:text-primary/80 font-medium text-sm sm:text-base"
          >
            <span aria-hidden="true">←</span>
            <span>{t('page.backHome')}</span>
          </Link>
        </div>

        <header className="space-y-1">
          <h1 className="flex items-center gap-2 text-2xl sm:text-3xl font-bold text-foreground font-heading">
            <User className="size-7 shrink-0" aria-hidden="true" />
            {t('page.title')}
          </h1>
          <p className="text-sm sm:text-base text-muted-foreground">
            {t(profile.isGuest ? 'page.guestSubtitle' : 'page.subtitle')}
          </p>
        </header>

        {/* Profile */}
        <section className="bg-card border border-border rounded-3xl shadow-soft p-5 sm:p-6 space-y-4">
          <div className="flex items-center gap-2">
            <UserCheck className="w-5 h-5 text-primary shrink-0" aria-hidden="true" />
            <h2 className="text-lg sm:text-xl font-bold text-foreground">{t('profile.title')}</h2>
          </div>

          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
            {(!profile.isGuest || profile.name?.trim()) && (
              <div className="rounded-2xl bg-muted/40 p-3">
                <dt className="text-xs text-muted-foreground">{t('profile.nameLabel')}</dt>
                <dd className="font-medium text-foreground mt-0.5 break-words">
                  {profile.name || t('profile.nameNotSet')}
                </dd>
              </div>
            )}
            {!profile.isGuest && (
              <div className="rounded-2xl bg-muted/40 p-3">
                <dt className="text-xs text-muted-foreground">{t('profile.emailLabel')}</dt>
                <dd className="font-medium text-foreground mt-0.5 break-all">{profile.email}</dd>
              </div>
            )}
            <div className="rounded-2xl bg-muted/40 p-3">
              <dt className="text-xs text-muted-foreground">{t('profile.signInMethodLabel')}</dt>
              <dd className="font-medium text-foreground mt-0.5">
                {profile.isGuest
                  ? t('profile.signInMethodGuest')
                  : profile.hasPassword
                    ? t('profile.signInMethodPassword')
                    : t('profile.signInMethodGoogle')}
              </dd>
            </div>
            <div className="rounded-2xl bg-muted/40 p-3">
              <dt className="text-xs text-muted-foreground">{t('profile.createdAtLabel')}</dt>
              <dd className="font-medium text-foreground mt-0.5">{createdDate}</dd>
            </div>
          </dl>
          {!profile.isGuest && (profile.hasGoogle || googleEnabled) && (
            <div className="space-y-2">
              {profile.hasGoogle ? (
                <p className="text-sm text-muted-foreground">{t('google.linked')}</p>
              ) : (
                <button
                  type="button"
                  disabled={googleLoading}
                  onClick={handleGoogleLink}
                  className="px-4 py-2 rounded-xl border border-border text-sm font-semibold hover:bg-muted disabled:opacity-50"
                >
                  {t('google.link')}
                </button>
              )}
              {googleResult === 'expired' && <p role="alert">{t('google.expired')}</p>}
              {googleResult === 'unverified' && <p role="alert">{t('google.unverified')}</p>}
              {googleResult === 'email-mismatch' && <p role="alert">{t('google.emailMismatch')}</p>}
              {googleResult === 'conflict' && <p role="alert">{t('google.conflict')}</p>}
              {googleResult === 'failed' && <p role="alert">{t('google.failed')}</p>}
            </div>
          )}
        </section>

        {profile.isGuest && (
          <section className="bg-card border border-border rounded-3xl shadow-soft p-5 sm:p-6 space-y-3">
            <p className="text-sm text-muted-foreground">{t('page.guestSaveHint')}</p>
            <Link
              href="/register"
              className="inline-flex items-center justify-center px-5 py-2.5 rounded-xl bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90 transition-colors"
            >
              {t('page.saveAccountCta')}
            </Link>
          </section>
        )}

        {/* Password Change: a guest has no password to change */}
        {!profile.isGuest && (
          <section className="bg-card border border-border rounded-3xl shadow-soft p-5 sm:p-6 space-y-4">
            <div className="flex items-center gap-2">
              <KeyRound className="w-5 h-5 text-primary shrink-0" aria-hidden="true" />
              <h2 className="text-lg sm:text-xl font-bold text-foreground">
                {t('password.title')}
              </h2>
            </div>

            {profile.hasPassword ? (
              <>
                <p className="text-sm text-muted-foreground">{t('password.description')}</p>
                <form onSubmit={handlePasswordSubmit} className="space-y-4">
                  <div>
                    <label
                      htmlFor="currentPassword"
                      className="block text-sm font-medium text-foreground mb-1"
                    >
                      {t('password.currentLabel')}
                    </label>
                    <div className="relative">
                      <input
                        id="currentPassword"
                        name="currentPassword"
                        type={showCurrentPassword ? 'text' : 'password'}
                        autoComplete="current-password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        required
                        placeholder={t('password.currentPlaceholder')}
                        className="w-full px-4 py-2.5 pr-11 rounded-xl border border-gray-300 bg-white text-gray-900 focus:ring-2 focus:ring-primary focus:border-transparent"
                      />
                      <button
                        type="button"
                        onClick={() => setShowCurrentPassword((prev) => !prev)}
                        className="absolute inset-y-0 right-0 px-3 text-gray-500 hover:text-gray-700"
                        aria-label={
                          showCurrentPassword
                            ? tAuth('common.hidePassword')
                            : tAuth('common.showPassword')
                        }
                      >
                        {showCurrentPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="newPassword"
                      className="block text-sm font-medium text-foreground mb-1"
                    >
                      {t('password.newLabel')}
                    </label>
                    <div className="relative">
                      <input
                        id="newPassword"
                        name="newPassword"
                        type={showNewPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        required
                        placeholder={tAuth('common.passwordMinPlaceholder', {
                          min: PASSWORD_MIN_LENGTH,
                        })}
                        className="w-full px-4 py-2.5 pr-11 rounded-xl border border-gray-300 bg-white text-gray-900 focus:ring-2 focus:ring-primary focus:border-transparent"
                      />
                      <button
                        type="button"
                        onClick={() => setShowNewPassword((prev) => !prev)}
                        className="absolute inset-y-0 right-0 px-3 text-gray-500 hover:text-gray-700"
                        aria-label={
                          showNewPassword
                            ? tAuth('common.hidePassword')
                            : tAuth('common.showPassword')
                        }
                      >
                        {showNewPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="confirmNewPassword"
                      className="block text-sm font-medium text-foreground mb-1"
                    >
                      {t('password.confirmLabel')}
                    </label>
                    <div className="relative">
                      <input
                        id="confirmNewPassword"
                        name="confirmNewPassword"
                        type={showConfirmPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        required
                        placeholder={tAuth('common.confirmPasswordPlaceholder')}
                        className="w-full px-4 py-2.5 pr-11 rounded-xl border border-gray-300 bg-white text-gray-900 focus:ring-2 focus:ring-primary focus:border-transparent"
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((prev) => !prev)}
                        className="absolute inset-y-0 right-0 px-3 text-gray-500 hover:text-gray-700"
                        aria-label={
                          showConfirmPassword
                            ? tAuth('common.hidePassword')
                            : tAuth('common.showPassword')
                        }
                      >
                        {showConfirmPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                      </button>
                    </div>
                  </div>

                  {passwordError && (
                    <div className="bg-red-50 text-red-700 px-4 py-3 rounded-xl text-sm">
                      {errorText(passwordError)}
                    </div>
                  )}

                  {passwordSuccess && (
                    <div className="bg-green-50 text-green-700 px-4 py-3 rounded-xl text-sm">
                      {passwordSuccess}
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={passwordLoading}
                    className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90 disabled:opacity-50 transition-colors"
                  >
                    {passwordLoading ? t('password.submitting') : t('password.submit')}
                  </button>
                </form>
              </>
            ) : (
              <div className="rounded-2xl bg-blue-50 border border-blue-200 p-4 space-y-1">
                <p className="text-sm font-semibold text-blue-900">
                  {t('password.googleNoticeTitle')}
                </p>
                <p className="text-sm text-blue-800">{t('password.googleNoticeBody')}</p>
              </div>
            )}
          </section>
        )}

        {/* The only active administrator keeps the account: the shop needs one. The server
            refuses the deletion as well; this only replaces a form that cannot succeed. */}
        {!profile.isGuest && profile.isOnlyAdmin && (
          <section className="bg-card border border-border rounded-3xl shadow-soft p-5 sm:p-6">
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <ShieldAlert className="w-5 h-5 shrink-0" aria-hidden="true" />
              <span>{t('delete.onlyAdmin')}</span>
            </p>
          </section>
        )}

        {/* Delete Account: a guest is removed by cleanup, not from this page */}
        {!profile.isGuest && !profile.isOnlyAdmin && (
          <section className="bg-card border border-red-200 rounded-3xl shadow-soft p-5 sm:p-6 space-y-4">
            <div className="flex items-center gap-2 text-red-700">
              <ShieldAlert className="w-5 h-5 shrink-0" aria-hidden="true" />
              <h2 className="text-lg sm:text-xl font-bold">{t('delete.title')}</h2>
            </div>
            <p className="text-sm text-muted-foreground">{t('delete.description')}</p>

            <form onSubmit={handleDeleteSubmit} className="space-y-4">
              {profile.hasPassword ? (
                <div>
                  <p className="text-sm font-medium text-foreground mb-1.5">
                    {t('delete.passwordPrompt')}
                  </p>
                  <label htmlFor="deletePassword" className="sr-only">
                    {t('delete.passwordLabel')}
                  </label>
                  <div className="relative">
                    <input
                      id="deletePassword"
                      name="deletePassword"
                      type={showDeletePassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={deleteInput}
                      onChange={(e) => setDeleteInput(e.target.value)}
                      required
                      placeholder={t('delete.passwordPlaceholder')}
                      className="w-full px-4 py-2.5 pr-11 rounded-xl border border-red-200 bg-white text-gray-900 focus:ring-2 focus:ring-red-500 focus:border-transparent"
                    />
                    <button
                      type="button"
                      onClick={() => setShowDeletePassword((prev) => !prev)}
                      className="absolute inset-y-0 right-0 px-3 text-gray-500 hover:text-gray-700"
                      aria-label={
                        showDeletePassword
                          ? tAuth('common.hidePassword')
                          : tAuth('common.showPassword')
                      }
                    >
                      {showDeletePassword ? <EyeOff size={18} /> : <Eye size={18} />}
                    </button>
                  </div>
                </div>
              ) : (
                <div>
                  <label
                    htmlFor="deleteConfirmation"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    {t('delete.phrasePrompt', { word: phraseWord })}
                  </label>
                  <input
                    id="deleteConfirmation"
                    name="deleteConfirmation"
                    type="text"
                    value={deleteInput}
                    onChange={(e) => setDeleteInput(e.target.value)}
                    required
                    placeholder={phraseWord}
                    className="w-full px-4 py-2.5 rounded-xl border border-red-200 bg-white text-gray-900 focus:ring-2 focus:ring-red-500 focus:border-transparent"
                  />
                </div>
              )}

              {deleteError && (
                <div className="bg-red-50 text-red-700 px-4 py-3 rounded-xl text-sm">
                  {errorText(deleteError)}
                </div>
              )}

              <button
                type="submit"
                disabled={deleteLoading || !deleteInput.trim()}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold text-sm disabled:opacity-50 transition-colors"
              >
                <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{deleteLoading ? t('delete.submitting') : t('delete.submit')}</span>
              </button>
            </form>
          </section>
        )}
      </div>
    </div>
  );
}
