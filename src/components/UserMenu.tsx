'use client';

import { signOut } from 'next-auth/react';
import { revokeDrafts } from '@/lib/own-product-draft';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { User } from 'lucide-react';
import LanguageSwitcher from '@/components/LanguageSwitcher';
import { isMobileNavShown } from '@/components/layout/MobileNav';
import { cn } from '@/lib/utils';
import { useRefreshedSession } from '@/providers/SessionRefresh';

export default function UserMenu() {
  const { data: session, status } = useRefreshedSession();
  const t = useTranslations();
  const pathname = usePathname();

  if (status === 'loading') {
    return (
      <div className="flex items-center gap-2 text-gray-500">
        <LanguageSwitcher />
        <span className="text-sm">{t('common.loading')}</span>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex items-center gap-2 sm:gap-3">
        <LanguageSwitcher />
        <Link
          href="/login"
          className="text-xs sm:text-sm text-gray-600 hover:text-gray-900 transition-colors whitespace-nowrap"
        >
          {t('nav.login')}
        </Link>
        <Link
          href="/register"
          className="text-xs sm:text-sm bg-blue-600 hover:bg-blue-700 text-white px-2.5 sm:px-3 py-1.5 rounded-lg transition-colors whitespace-nowrap"
        >
          {t('nav.register')}
        </Link>
      </div>
    );
  }

  if (session.user?.isGuest) {
    return (
      <div className="flex items-center gap-2 sm:gap-3">
        <LanguageSwitcher />
        <span className="text-xs sm:text-sm font-medium text-gray-700 bg-gray-100 px-2.5 py-1 rounded-full whitespace-nowrap">
          {t('nav.guest')}
        </span>
        <Link
          href="/login"
          className="text-sm text-gray-600 hover:text-gray-900 transition-colors whitespace-nowrap"
        >
          {t('nav.login')}
        </Link>
        <Link
          href="/register"
          className="hidden sm:inline-block text-sm bg-blue-600 hover:bg-blue-700 text-white px-3 py-1.5 rounded-lg transition-colors whitespace-nowrap"
        >
          {t('nav.register')}
        </Link>
      </div>
    );
  }

  const isAdmin = session.user?.role === 'ADMIN';

  // The links give way when the row is too long for the screen, "Sign out" does not.
  return (
    <div className="flex min-w-0 flex-wrap sm:flex-nowrap items-center justify-end gap-x-2 sm:gap-3">
      <LanguageSwitcher />
      {isAdmin && (
        <Link
          href="/admin"
          className="text-xs sm:text-sm bg-purple-600 hover:bg-purple-700 text-white px-2 sm:px-3 py-1.5 rounded-lg transition-colors min-w-0 truncate"
        >
          {t('nav.admin')}
        </Link>
      )}
      <Link
        href="/account"
        aria-label={t('nav.account')}
        className={cn(
          'min-w-0 items-center gap-1.5 text-xs sm:text-sm font-medium text-gray-700 hover:text-primary transition-colors whitespace-nowrap',
          // Below `sm` the bottom navigation already links to the account.
          isMobileNavShown(pathname) ? 'hidden sm:inline-flex' : 'inline-flex'
        )}
      >
        <User className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span className="hidden md:inline max-w-[160px] truncate">
          {session.user?.name || session.user?.email || t('nav.account')}
        </span>
        <span className="truncate md:hidden">{t('nav.account')}</span>
      </Link>
      <button
        onClick={() => {
          revokeDrafts();
          void signOut({ callbackUrl: '/' });
        }}
        // The area of a finger. It grows into the gap on the left only: on the right is the margin of
        // the page, and in landscape the notch.
        className="-ml-2 min-h-[44px] min-w-11 shrink-0 pl-2 text-right text-xs sm:text-sm text-red-600 hover:text-red-700 transition-colors whitespace-nowrap"
      >
        {t('nav.logout')}
      </button>
    </div>
  );
}
