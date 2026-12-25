'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ShoppingCart, History, Star, Grid, LogIn, User } from 'lucide-react';
import { useShopperState } from '@/hooks/useShopperState';
import { cn } from '@/lib/utils';

const accountNavItems = [
  { href: '/lists', label: 'lists', icon: ShoppingCart },
  { href: '/categories', label: 'categories', icon: Grid },
  { href: '/categories/favorites', label: 'favorites', icon: Star },
  { href: '/history', label: 'history', icon: History },
  { href: '/account', label: 'account', icon: User },
] as const;

const guestNavItems = [
  { href: '/lists', label: 'myList', icon: ShoppingCart },
  { href: '/categories', label: 'catalog', icon: Grid },
  { href: '/account', label: 'account', icon: User },
] as const;

const visitorNavItems = [
  { href: '/categories', label: 'catalog', icon: Grid },
  { href: '/login', label: 'login', icon: LogIn },
] as const;

const NAV_ITEMS = {
  loading: [],
  visitor: visitorNavItems,
  guest: guestNavItems,
  account: accountNavItems,
} as const;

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
  const tGuest = useTranslations('guest.nav');
  // Until the session is known the bar keeps its place without links: a signed-in shopper must
  // never see the visitor's navigation.
  const navItems = NAV_ITEMS[useShopperState()];

  if (!isMobileNavShown(pathname)) {
    return null;
  }

  return (
    <nav className="fixed bottom-0 left-0 right-0 bg-white/80 backdrop-blur-lg border-t border-border pl-[max(8px,env(safe-area-inset-left))] pr-[max(8px,env(safe-area-inset-right))] pb-safe-bottom z-(--z-mobile-nav) sm:hidden">
      <div className="@container flex justify-between items-center h-16 max-w-md mx-auto">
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
                'flex flex-col items-center justify-center flex-1 min-w-0 h-full gap-1 transition-colors',
                isActive ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              <div className={cn('relative transition-transform', isActive && 'scale-110')}>
                <Icon size={24} strokeWidth={isActive ? 2.5 : 2} />
                {isActive && (
                  <div className="absolute -top-1 -right-1 w-2 h-2 bg-secondary rounded-full" />
                )}
              </div>
              {/* The size follows the bar, not only the font setting: the longest label of the three
                  languages keeps inside its fifth of a 320px screen. */}
              <span className="whitespace-nowrap text-[length:min(0.6875rem,3.3cqi)] leading-tight font-bold">
                {item.label === 'myList' ? tGuest('myList') : t(item.label)}
              </span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
