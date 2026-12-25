'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import AccountSheet from '@/components/account/AccountSheet';
import { CLEAR_OF_BARS } from '@/components/account/AccountRow';
import { currentReturnPath, withReturnPath } from '@/lib/return-path';
import { cn } from '@/lib/utils';
import { useFamilySwitch } from '@/providers/FamilySwitch';

/** The closed function a guest pressed; the offer says why it needs an account. */
export type OfferReason = 'newList' | 'favorites' | 'history' | 'ownProducts';

type OfferProps = {
  reason?: OfferReason;
  /** Runs before the page is left, to keep what the address cannot carry. */
  onBeforeLeave?: () => void;
};

function OfferBody({ reason, onBeforeLeave }: OfferProps) {
  const t = useTranslations('guest.offer');
  const { enabled: hasFamily } = useFamilySwitch();
  return (
    <>
      <p className="mb-4 mt-3 text-muted-foreground">
        {/* First, because they go on from the title: "it" is the list there. */}
        {t(hasFamily ? 'benefitsWithFamily' : 'benefits')}
        {reason && ` ${t(`reasons.${reason}`)}`}
      </p>
      {/* An offer is shown only after the session is known, so it is never rendered on the server. */}
      <Link
        href={withReturnPath('/register', currentReturnPath())}
        onClick={onBeforeLeave}
        className={cn(
          CLEAR_OF_BARS,
          'flex min-h-12 w-full items-center justify-center rounded-2xl bg-primary px-3 py-3 text-center text-[1.0625rem] font-bold leading-tight text-primary-foreground transition-colors hover:bg-primary/90'
        )}
      >
        {t('create')}
      </Link>
    </>
  );
}

/** The offer of an account to a guest, as a card in the page. Registration returns to this page. */
export function AccountOfferCard({ className, ...props }: OfferProps & { className?: string }) {
  const t = useTranslations('guest.offer');
  return (
    <section className={cn('rounded-[22px] border border-border bg-card p-[17px]', className)}>
      <h2 className="font-heading text-[1.375rem] font-bold leading-tight text-foreground">
        {t('title')}
      </h2>
      <OfferBody {...props} />
    </section>
  );
}

/** The same offer over the page, for a press on a closed function. */
export function AccountOfferSheet({ onClose, ...props }: OfferProps & { onClose: () => void }) {
  const t = useTranslations('guest.offer');
  return (
    <AccountSheet title={t('title')} onClose={onClose}>
      <OfferBody {...props} />
    </AccountSheet>
  );
}
