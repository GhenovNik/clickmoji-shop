'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';

/** Stands in place of a family screen that cannot be shown, with the way back to the lists. */
export default function FamilyNotice({ children }: { children: ReactNode }) {
  const t = useTranslations('family.join');
  return (
    <div
      role="alert"
      className="mx-auto max-w-md rounded-2xl bg-white p-[32px] text-center shadow-lg"
    >
      <p className="mb-6 text-lg text-gray-700">{children}</p>
      <Link
        href="/lists"
        className="inline-flex min-h-11 items-center rounded-xl bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700"
      >
        {t('toLists')}
      </Link>
    </div>
  );
}
