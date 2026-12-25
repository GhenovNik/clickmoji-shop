'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';

/** Stands in place of a family screen that cannot be shown, with the way back to the lists. */
export default function FamilyNotice({
  children,
  catalogue = false,
}: {
  children: ReactNode;
  /** In the catalogue: also the way to the ordinary one, which adds to a personal list. */
  catalogue?: boolean;
}) {
  const t = useTranslations('family.join');
  const tNav = useTranslations('nav');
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
      {catalogue && (
        <p className="mt-4">
          <Link
            href="/categories"
            className="inline-flex min-h-11 items-center text-blue-600 underline hover:text-blue-800"
          >
            {tNav('catalog')}
          </Link>
        </p>
      )}
    </div>
  );
}
