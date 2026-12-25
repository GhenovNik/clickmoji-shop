'use client';

import { useTranslations } from 'next-intl';
import { UsersRound } from 'lucide-react';
import AccountRow from '@/components/account/AccountRow';
import { useFamily } from '@/hooks/family/useFamily';

/** "My family" on the account page, with the number of members. Mounted only while it is on. */
export default function FamilyAccountRow({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations('family.sheet');
  const { family } = useFamily();
  const count = family?.members.length;
  return (
    <AccountRow
      icon={UsersRound}
      tint="bg-green-100 text-green-800"
      label={t('title')}
      value={count ? { text: String(count), label: t('count', { count }) } : undefined}
      onOpen={onOpen}
    />
  );
}
