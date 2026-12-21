'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useSession } from 'next-auth/react';
import { ShoppingCart, History, Star, Grid, LogIn, User } from 'lucide-react';
import { cn } from '@/lib/utils';

const authenticatedNavItems = [
  { href: '/lists', label: 'lists', icon: ShoppingCart, emoji: '🛒' },
  { href: '/categories', label: 'categories', icon: Grid, emoji: '📁' },
  { href: '/categories/favorites', label: 'favorites', icon: Star, emoji: '⭐' },
  { href: '/history', label: 'history', icon: History, emoji: '📜' },
  { href: '/account', label: 'account', icon: User, emoji: '👤' },
] as const;

const anonymousNavItems = [
  { href: '/categories', label: 'catalog', icon: Grid, emoji: '📁' },
  { href: '/login', label: 'login', icon: LogIn, emoji: '🔐' },
] as const;

// Pages that render no bottom navigation at any width.
const PATHS_WITHOUT_MOBILE_NAV = ['/login', '/register', '/forgot-password', '/reset-password'];

// Whether MobileNav renders on this page. Where it does, it is visible below `sm` only
// (the `sm:hidden` class below), and the header leaves the account link to it there.
export function isMobileNavShown(pathname: string | null) {
  return pathname === null || !PATHS_WITHOUT_MOBILE_NAV.includes(pathname);
}

export default function MobileNav() {
  const pathname = usePathname();
  const t = useTranslations('nav');
  const { data: session } = useSession();
  const navItems = session?.user ? authenticatedNavItems : anonymousNavItems;

  if (!isMobileNavShown(pathname)) {
    return null;
  }

  return (
    <nav className="fixed bottom-0 left-0 right-0 bg-white/80 backdrop-blur-lg border-t border-border px-safe-4 pb-safe-bottom z-(--z-mobile-nav) sm:hidden">
      <div className="flex justify-between items-center h-16 max-w-md mx-auto">
        {navItems.map((item) => {
          const isFavoritesRoute = pathname.startsWith('/categories/favorites');
          const isCategoryRoute = pathname.startsWith('/categories');
          const isActive =
            item.href === '/categories'
              ? isCategoryRoute && !isFavoritesRoute
              : item.href === '/categories/favorites'
                ? isFavoritesRoute
                : pathname.startsWith(item.href);
          const Icon = item.icon;

          return (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                'flex flex-col items-center justify-center flex-1 h-full gap-1 transition-colors',
                isActive ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              <div className={cn('relative transition-transform', isActive && 'scale-110')}>
                <Icon size={24} strokeWidth={isActive ? 2.5 : 2} />
                {isActive && (
                  <div className="absolute -top-1 -right-1 w-2 h-2 bg-secondary rounded-full" />
                )}
              </div>
              <span className="text-[10px] font-bold uppercase tracking-wider">
                {t(item.label)}
              </span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
