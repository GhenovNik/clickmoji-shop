'use client';

import { useTranslations } from 'next-intl';
import { UsersRound } from 'lucide-react';
import AccountRow from '@/components/account/AccountRow';
import { useFamily } from '@/hooks/family/useFamily';
import { useFamilyNotifications } from '@/hooks/family/useFamilyNotifications';

/**
 * "My family" on the account page, with the number of unread notifications and of members. Mounted
 * only while it is on.
 */
export default function FamilyAccountRow({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations('family.sheet');
  const tNotifications = useTranslations('family.notifications');
  const { family } = useFamily();
  const { unread } = useFamilyNotifications(family?.membership ?? null);
  const count = family?.members.length;
  return (
    <AccountRow
      icon={UsersRound}
      tint="bg-green-100 text-green-800"
      label={t('title')}
      value={count ? { text: String(count), label: t('count', { count }) } : undefined}
      news={
        unread
          ? { text: String(unread), label: tNotifications('unread', { count: unread }) }
          : undefined
      }
      onOpen={onOpen}
    />
  );
}
