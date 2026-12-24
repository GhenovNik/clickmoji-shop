'use client';

import { useTranslations } from 'next-intl';

/** Stands in place of the content when loading failed and there is nothing earlier to show. */
export default function LoadFailed({ onRetry }: { onRetry: () => unknown }) {
  const t = useTranslations('common.loadState');

  return (
    <div role="alert" className="rounded-2xl bg-white p-8 text-center shadow-lg">
      <p className="mb-6 text-lg text-gray-700">{t('failed')}</p>
      <button
        type="button"
        onClick={() => void onRetry()}
        className="min-h-11 rounded-xl bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700"
      >
        {t('retry')}
      </button>
    </div>
  );
}
