import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import type { AdminOwnerRefusal as Reason } from '@/lib/admin-owner';

/**
 * Shown on /admin to a signed-in, non-guest administrator who is not the configured owner
 * (AGE-2094). It names the reason and the visitor's own account id, never the owner id.
 */
export default async function AdminOwnerRefusal({
  reason,
  accountId,
}: {
  reason: Reason;
  accountId: string;
}) {
  const t = await getTranslations({ locale: 'ru', namespace: 'admin.ownerRefusal' });

  return (
    <div className="container mx-auto max-w-2xl px-4 py-8">
      <h1 className="text-2xl font-bold text-gray-900">{t('title')}</h1>
      <p role="alert" className="mt-4 text-gray-800">
        {reason === 'not_configured' ? t('notConfigured') : t('notOwner')}
      </p>
      <p className="mt-4 text-gray-700">
        {t('accountId')}{' '}
        <code className="break-all rounded bg-gray-100 px-1 py-0.5 text-sm">{accountId}</code>
      </p>
      <p className="mt-2 text-gray-700">{t('recovery')}</p>
      <Link href="/" className="mt-6 inline-block text-blue-600 hover:text-blue-700">
        {t('backHome')}
      </Link>
    </div>
  );
}
