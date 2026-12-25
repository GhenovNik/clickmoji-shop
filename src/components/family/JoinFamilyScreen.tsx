'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useTranslations } from 'next-intl';
import { useQueryClient } from '@tanstack/react-query';
import { SheetButton, SheetError } from '@/components/account/AccountSheet';
import LoadFailed from '@/components/ui/LoadFailed';
import { familyRequest, FamilyRequestError } from '@/hooks/family/family-request';
import {
  adoptFamily,
  useFamily,
  useFamilyErrorText,
  useFamilyRefusal,
} from '@/hooks/family/useFamily';
import type { FamilyView } from '@/lib/family/membership';
import {
  forgetInvitation,
  pendingInvitation,
  rememberInvitation,
} from '@/lib/family/pending-invitation';
import { FAMILY_JOIN_PATH, FAMILY_LISTS_PATH, invitationToken } from '@/lib/family/protocol';
import { useFamilySwitch } from '@/providers/FamilySwitch';
import FamilyNotice from './FamilyNotice';

const LINK_BUTTON =
  'flex min-h-12 w-full items-center justify-center rounded-2xl px-3 py-3 text-center text-[1.0625rem] font-bold leading-tight transition-colors';

/** An opened invitation. Opening it asks nothing about it: only the press on "Join" sends it. */
export default function JoinFamilyScreen() {
  const t = useTranslations('family');
  const tCommon = useTranslations('common');
  const router = useRouter();
  const client = useQueryClient();
  const { data: session, status } = useSession();
  const { enabled } = useFamilySwitch();
  const { family, failed, retry } = useFamily();
  const refuse = useFamilyRefusal();
  const errorText = useFamilyErrorText();
  // `undefined` until the browser has read the address.
  const [token, setToken] = useState<string | null>();
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    const read = () => {
      const opened = invitationToken(window.location.href);
      if (opened) {
        rememberInvitation(opened);
        // Not in the address any more: it would stay in the history and in a copied link.
        window.history.replaceState(window.history.state, '', FAMILY_JOIN_PATH);
        setError(null);
      }
      setToken(pendingInvitation());
    };
    read();
    // Another link opened in the same tab changes only the fragment and loads nothing.
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);

  const alreadyMember = Boolean(family) && !joining;
  useEffect(() => {
    if (alreadyMember) forgetInvitation();
  }, [alreadyMember]);

  if (!enabled) return <FamilyNotice>{t('errors.off')}</FamilyNotice>;
  // A press that has just succeeded makes the person a member; the page is already leaving.
  if (alreadyMember) return <FamilyNotice>{t('errors.alreadyMember')}</FamilyNotice>;
  if (token === null) return <FamilyNotice>{t('join.noInvitation')}</FamilyNotice>;

  const account = Boolean(session?.user) && !session?.user.isGuest;
  const loading = !token || status === 'loading' || (account && family === undefined && !failed);

  const join = async () => {
    setJoining(true);
    setError(null);
    try {
      const joined = await familyRequest<{ family: FamilyView | null }>('/join', {
        method: 'POST',
        body: { token },
      });
      forgetInvitation();
      await adoptFamily(client, joined.family);
      router.push(FAMILY_LISTS_PATH);
    } catch (caught) {
      refuse(caught);
      // A refused link stays on this page only: the next sign-in must not lead here again.
      if (caught instanceof FamilyRequestError && caught.code === 'INVITATION_INVALID')
        forgetInvitation();
      setError(caught);
      setJoining(false);
    }
  };

  return (
    <div className="wrap-long-words mx-auto max-w-[480px] py-5">
      <section className="rounded-[22px] border border-border bg-card p-[17px]">
        <h1 className="font-heading text-[1.375rem] font-bold leading-tight text-foreground">
          {t('join.title')}
        </h1>
        <p className="mb-4 mt-3 text-muted-foreground">{t('join.description')}</p>
        {loading ? (
          <p role="status" className="py-3 text-center text-muted-foreground">
            {tCommon('loading')}
          </p>
        ) : account && failed ? (
          <>
            <p className="mb-3 text-red-700">{t('join.checkFailed')}</p>
            <LoadFailed onRetry={retry} />
          </>
        ) : account ? (
          <div className="space-y-2.5">
            {error !== null && <SheetError>{errorText(error)}</SheetError>}
            <SheetButton onClick={() => void join()} disabled={joining}>
              {t(joining ? 'join.joining' : 'join.submit')}
            </SheetButton>
            <SheetButton
              tone="plain"
              disabled={joining}
              onClick={() => {
                forgetInvitation();
                router.push('/lists');
              }}
            >
              {t('join.decline')}
            </SheetButton>
          </div>
        ) : (
          <div className="space-y-2.5">
            <p className="pb-1">{t('join.signInHint')}</p>
            <Link
              href={`/login?callbackUrl=${encodeURIComponent(FAMILY_JOIN_PATH)}`}
              className={`${LINK_BUTTON} bg-primary text-primary-foreground hover:bg-primary/90`}
            >
              {t('join.signIn')}
            </Link>
            <Link
              href="/register"
              className={`${LINK_BUTTON} bg-primary/10 text-primary hover:bg-primary/15`}
            >
              {t('join.register')}
            </Link>
          </div>
        )}
      </section>
    </div>
  );
}
