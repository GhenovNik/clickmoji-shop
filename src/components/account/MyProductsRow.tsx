'use client';

import { Package } from 'lucide-react';
import { useTranslations } from 'next-intl';
import AccountRow from '@/components/account/AccountRow';
import { useOwnProducts } from '@/hooks/useOwnProducts';

/** «My products» on the account page, with their number once it is known. */
export default function MyProductsRow({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations('account.products');
  const { data } = useOwnProducts();
  const count = data?.products.length;
  return (
    <AccountRow
      icon={Package}
      tint="bg-amber-100 text-amber-800"
      label={t('title')}
      value={
        count === undefined ? undefined : { text: String(count), label: t('count', { count }) }
      }
      onOpen={onOpen}
    />
  );
}
