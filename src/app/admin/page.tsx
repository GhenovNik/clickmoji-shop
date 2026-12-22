import Link from 'next/link';
import { readAdminPageAccess } from '@/lib/admin-page';
import { getLocale, getTranslations } from 'next-intl/server';
import { getImageLocaleCopy } from './image-locales/copy';

export default async function AdminPage() {
  // The layout shows the refusal; this page renders no admin links for a refused account.
  const access = await readAdminPageAccess();
  if (access.status !== 'owner') return null;

  const [t, locale] = await Promise.all([getTranslations('admin'), getLocale()]);

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="container mx-auto px-4 py-8">
        <div className="mb-8">
          <Link href="/" className="text-blue-600 hover:text-blue-700 text-sm mb-4 inline-block">
            {t('dashboard.backHome')}
          </Link>
          <h1 className="text-4xl font-bold text-gray-900">{t('dashboard.title')}</h1>
          <p className="text-gray-600 mt-2">{t('dashboard.subtitle')}</p>
        </div>

        <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6">
          <Link
            href="/admin/categories"
            className="block p-8 bg-white rounded-xl shadow-md hover:shadow-lg transition-shadow border border-gray-200"
          >
            <div className="text-5xl mb-4">🗂️</div>
            <h2 className="text-2xl font-bold text-gray-900 mb-2">
              {t('dashboard.categoriesTitle')}
            </h2>
            <p className="text-gray-600">{t('dashboard.categoriesDescription')}</p>
          </Link>

          <Link
            href="/admin/products"
            className="block p-8 bg-white rounded-xl shadow-md hover:shadow-lg transition-shadow border border-gray-200"
          >
            <div className="text-5xl mb-4">🛍️</div>
            <h2 className="text-2xl font-bold text-gray-900 mb-2">
              {t('dashboard.productsTitle')}
            </h2>
            <p className="text-gray-600">{t('dashboard.productsDescription')}</p>
          </Link>

          <Link
            href="/admin/users"
            className="block p-8 bg-white rounded-xl shadow-md hover:shadow-lg transition-shadow border border-gray-200"
          >
            <div className="text-5xl mb-4">👥</div>
            <h2 className="text-2xl font-bold text-gray-900 mb-2">{t('dashboard.usersTitle')}</h2>
            <p className="text-gray-600">{t('dashboard.usersDescription')}</p>
          </Link>

          <Link
            href="/admin/funnel"
            className="block p-8 bg-white rounded-xl shadow-md hover:shadow-lg transition-shadow border border-gray-200"
          >
            <div className="text-5xl mb-4">📊</div>
            <h2 className="text-2xl font-bold text-gray-900 mb-2">{t('dashboard.funnelTitle')}</h2>
            <p className="text-gray-600">{t('dashboard.funnelDescription')}</p>
          </Link>
          <Link
            href="/admin/image-locales"
            className="block p-8 bg-white rounded-xl shadow-md hover:shadow-lg transition-shadow border border-gray-200"
          >
            <h2 className="text-2xl font-bold text-gray-900">{getImageLocaleCopy(locale).title}</h2>
          </Link>
        </div>
      </div>
    </div>
  );
}
