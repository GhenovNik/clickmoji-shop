'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { getProviders, signOut, useSession } from 'next-auth/react';
import { useTranslations } from 'next-intl';
import {
  Camera,
  ChevronRight,
  KeyRound,
  PencilLine,
  Share2,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import AccessSheet from '@/components/account/AccessSheet';
import AvatarSheet from '@/components/account/AvatarSheet';
import DeleteAccountSheet from '@/components/account/DeleteAccountSheet';
import EditProfileSheet from '@/components/account/EditProfileSheet';
import ShareSheet from '@/components/account/ShareSheet';
import {
  readAccountError,
  useAccountErrorText,
  type AccountError,
} from '@/components/account/account-errors';
import type { AccountProfile } from '@/components/account/account-profile';
import { Avatar } from '@/components/ui/Avatar';
import { openModalFromTrigger } from '@/components/ui/Modal';
import { cn } from '@/lib/utils';
import { useRefreshSession } from '@/providers/SessionRefresh';

type SheetName = 'avatar' | 'edit' | 'access' | 'share' | 'delete';
type SavedNotice = 'avatar' | 'name' | 'password';
const SAVED_TEXTS = {
  avatar: 'avatar.saved',
  name: 'edit.saved',
  password: 'password.success',
} as const satisfies Record<SavedNotice, string>;

// `?google=` of the return from Google (src/lib/auth.ts) and the message of each refusal.
const GOOGLE_REFUSALS = {
  expired: 'expired',
  unverified: 'unverified',
  'email-mismatch': 'emailMismatch',
  conflict: 'conflict',
  failed: 'failed',
} as const;

// The header and the bottom navigation are fixed over the page. Without these margins a control
// that gets the focus from the keyboard can stay behind them.
const CLEAR_OF_BARS = 'scroll-mt-20 scroll-mb-24';

// The end of the session gives the providers a new key, so the page is mounted again during the
// deletion and its state is lost. This says to the new copy why nobody is signed in.
let accountWasDeleted = false;

function AccountRow({
  icon: Icon,
  tint,
  label,
  onOpen,
}: {
  icon: LucideIcon;
  tint: string;
  label: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={openModalFromTrigger(onOpen)}
      className={cn(
        CLEAR_OF_BARS,
        'flex min-h-16 w-full items-center gap-[12px] px-[14px] py-3 text-left text-[1.0625rem] font-bold leading-tight text-foreground transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary'
      )}
    >
      <span
        className={cn('flex size-[39px] shrink-0 items-center justify-center rounded-[13px]', tint)}
      >
        <Icon size={22} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">{label}</span>
      <ChevronRight size={19} className="shrink-0 text-slate-500" aria-hidden="true" />
    </button>
  );
}

function RowGroup({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-[22px] border border-border bg-card">
      {children}
    </div>
  );
}

export default function AccountPage() {
  const router = useRouter();
  const { status } = useSession();
  const refreshSession = useRefreshSession();
  const t = useTranslations('account');
  const tCommon = useTranslations('common');
  const errorText = useAccountErrorText();

  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [profileError, setProfileError] = useState<AccountError | null>(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [googleResult, setGoogleResult] = useState<string | null>(null);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [saved, setSaved] = useState<SavedNotice | null>(null);
  const [accountDeleted, setAccountDeleted] = useState(false);
  const closeSheet = useCallback(() => setSheet(null), []);

  const routerRef = useRef(router);
  routerRef.current = router;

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

  useEffect(() => {
    if (accountDeleted) return;
    if (status === 'unauthenticated') {
      routerRef.current.push(accountWasDeleted ? '/login?deleted=true' : '/login');
      return;
    }
    if (status === 'authenticated') {
      accountWasDeleted = false;
      void loadProfile();
    }
  }, [status, accountDeleted, loadProfile]);

  async function handleDeleted() {
    setSheet(null);
    setAccountDeleted(true);
    accountWasDeleted = true;
    try {
      await signOut({ redirect: false });
    } catch {
      // Proceed to post-delete state even if client signOut call fails.
    }
    router.push('/login?deleted=true');
    router.refresh();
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

  if (status !== 'authenticated' || loadingProfile) {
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
          <div className="flex flex-wrap justify-center gap-3">
            <button
              type="button"
              onClick={() => void loadProfile()}
              className="min-h-11 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors"
            >
              {t('menu.retry')}
            </button>
            <Link
              href="/"
              className="inline-flex min-h-11 items-center px-4 py-2 rounded-xl border border-border text-sm font-semibold text-foreground hover:bg-muted transition-colors"
            >
              {t('page.backHome')}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const googleRefusal = Object.hasOwn(GOOGLE_REFUSALS, googleResult ?? '')
    ? GOOGLE_REFUSALS[googleResult as keyof typeof GOOGLE_REFUSALS]
    : null;
  // Anybody can write `?google=linked` into a link; the profile says whether it is true.
  const googleLinked = googleResult === 'linked' && profile.hasGoogle;
  const name = profile.name?.trim();
  const showSavedAvatar = (image: string) => {
    setProfile({ ...profile, image });
    setSaved('avatar');
  };

  return (
    <div className="wrap-long-words mx-auto max-w-[480px] py-5">
      <h1 className="font-heading text-[1.8125rem] font-bold leading-tight tracking-tight text-foreground">
        {t('page.title')}
      </h1>

      {/* The middle of a short name, the top of a long one: the avatar must not leave the screen. */}
      <div className="mb-6 mt-4 flex items-start gap-[12px]">
        {profile.isGuest ? (
          <Avatar userId={profile.id} image={profile.image} className="size-[68px]" />
        ) : (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={t('avatar.change')}
            onClick={openModalFromTrigger(() => setSheet('avatar'))}
            className={cn(
              CLEAR_OF_BARS,
              'relative shrink-0 rounded-full pr-[3px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary'
            )}
          >
            <Avatar userId={profile.id} image={profile.image} className="size-[68px]" />
            <span className="absolute bottom-0 right-0 flex size-[27px] items-center justify-center rounded-full border-2 border-white bg-primary text-primary-foreground">
              <Camera size={15} aria-hidden="true" />
            </span>
          </button>
        )}
        <div className="flex min-h-[68px] min-w-0 flex-1 flex-col justify-center">
          <p className="hyphens-none font-heading text-[1.3125rem] font-semibold leading-snug text-foreground">
            {name || t(profile.isGuest ? 'profile.signInMethodGuest' : 'menu.nameMissing')}
          </p>
          {/* An address must not get a hyphen that is not part of it. */}
          <p
            className={cn(
              'text-[0.9375rem] text-muted-foreground',
              !profile.isGuest && 'hyphens-none'
            )}
          >
            {profile.isGuest ? t('page.guestSubtitle') : profile.email}
          </p>
        </div>
      </div>

      {!profile.isGuest && (
        <>
          {googleRefusal && (
            <p role="alert" className="mb-4 rounded-2xl bg-red-50 px-4 py-3 text-red-700">
              {t(`google.${googleRefusal}`)}
            </p>
          )}
          <div role="status">
            {googleLinked && (
              <p className="mb-4 rounded-2xl bg-green-50 px-4 py-3 text-green-800">
                {t('google.linked')}
              </p>
            )}
            {saved && (
              <p className="mb-4 rounded-2xl bg-green-50 px-4 py-3 text-green-800">
                {t(SAVED_TEXTS[saved])}
              </p>
            )}
          </div>
        </>
      )}

      <div className="space-y-4">
        {profile.isGuest ? (
          <section className="rounded-[22px] border border-border bg-card p-[17px]">
            <h2 className="font-heading text-[1.375rem] font-bold leading-tight text-foreground">
              {t('menu.guestCardTitle')}
            </h2>
            <p className="mb-4 mt-3 text-muted-foreground">{t('page.guestSaveHint')}</p>
            <Link
              href="/register"
              className={cn(
                CLEAR_OF_BARS,
                'flex min-h-12 w-full items-center justify-center rounded-2xl bg-primary px-3 py-3 text-center text-[1.0625rem] font-bold leading-tight text-primary-foreground transition-colors hover:bg-primary/90'
              )}
            >
              {t('menu.createAccount')}
            </Link>
          </section>
        ) : (
          <RowGroup>
            <AccountRow
              icon={PencilLine}
              tint="bg-primary/10 text-primary"
              label={t('menu.editProfile')}
              onOpen={() => setSheet('edit')}
            />
            <AccountRow
              icon={KeyRound}
              tint="bg-blue-100 text-blue-700"
              label={t('menu.access')}
              onOpen={() => setSheet('access')}
            />
          </RowGroup>
        )}

        <RowGroup>
          <AccountRow
            icon={Share2}
            tint="bg-rose-100 text-rose-700"
            label={t('menu.share')}
            onOpen={() => setSheet('share')}
          />
        </RowGroup>

        {/* A guest is removed by cleanup, not from this page. The shop needs one administrator, so
            the only one gets the reason instead of a form that cannot succeed; the server refuses
            the deletion as well. */}
        {!profile.isGuest &&
          (profile.isOnlyAdmin ? (
            <p className="px-2 py-3 text-center text-[0.9375rem] text-muted-foreground">
              {t('delete.onlyAdmin')}
            </p>
          ) : (
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={openModalFromTrigger(() => setSheet('delete'))}
              className={cn(
                CLEAR_OF_BARS,
                'mx-auto flex min-h-11 items-center gap-2.5 rounded-xl px-4 py-2 text-[0.9375rem] font-bold text-red-700 transition-colors hover:bg-red-50'
              )}
            >
              <Trash2 size={18} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0">{t('menu.remove')}</span>
            </button>
          ))}
      </div>

      {sheet === 'share' && <ShareSheet onClose={closeSheet} />}
      {!profile.isGuest && sheet === 'avatar' && (
        <AvatarSheet
          profile={profile}
          onClose={closeSheet}
          onSaved={(image) => {
            showSavedAvatar(image);
            closeSheet();
          }}
        />
      )}
      {!profile.isGuest && sheet === 'edit' && (
        <EditProfileSheet
          profile={profile}
          onClose={closeSheet}
          onAvatarSaved={showSavedAvatar}
          onSaved={(savedName) => {
            setProfile({ ...profile, name: savedName });
            setSaved('name');
            closeSheet();
            // The header takes the name from the session.
            refreshSession();
          }}
        />
      )}
      {!profile.isGuest && sheet === 'access' && (
        <AccessSheet
          profile={profile}
          googleEnabled={googleEnabled}
          onClose={closeSheet}
          onPasswordChanged={() => {
            setSaved('password');
            closeSheet();
          }}
          onGoogleLinkStart={() => setGoogleResult(null)}
        />
      )}
      {!profile.isGuest && !profile.isOnlyAdmin && sheet === 'delete' && (
        <DeleteAccountSheet
          hasPassword={profile.hasPassword}
          onClose={closeSheet}
          onDeleted={() => void handleDeleted()}
        />
      )}
    </div>
  );
}
