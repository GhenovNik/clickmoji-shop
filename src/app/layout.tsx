import type { Metadata, Viewport } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getTranslations } from 'next-intl/server';
import './fonts/fonts.css';
import './globals.css';
import Providers from '@/components/Providers';
import PwaRegister from '@/components/PwaRegister';
import MobileNav from '@/components/layout/MobileNav';
import SiteFooter from '@/components/layout/SiteFooter';
import UserMenu from '@/components/UserMenu';
import Link from 'next/link';
import { Home } from 'lucide-react';
import { canonicalOrigin } from '@/lib/canonical-origin';
import { familyListsEnabled } from '@/lib/family/switch';
import { ownVariantsEnabled } from '@/lib/own-variants-switch';
import { FamilySwitchProvider } from '@/providers/FamilySwitch';
import { OwnVariantsSwitchProvider } from '@/providers/OwnVariantsSwitch';

export const metadata: Metadata = {
  metadataBase: new URL(canonicalOrigin()),
  applicationName: 'ClickMoji',
  title: {
    default: 'ClickMoji - Visual Shopping Lists',
    template: '%s | ClickMoji',
  },
  description:
    'A mobile-first shopping list app with emoji-based product selection and AI-assisted catalog tools.',
  manifest: '/manifest.json',
  alternates: {
    canonical: '/',
  },
  openGraph: {
    type: 'website',
    url: '/',
    siteName: 'ClickMoji',
    title: 'ClickMoji - Visual Shopping Lists',
    description:
      'Build and manage shopping lists with visual product selection, favorites, history, and AI-assisted catalog tools.',
    locale: 'en_US',
    alternateLocale: ['ru_RU', 'es_ES'],
  },
  twitter: {
    card: 'summary',
    title: 'ClickMoji - Visual Shopping Lists',
    description: 'A mobile-first, emoji-first shopping list application.',
  },
  icons: {
    icon: '/icon.svg',
    apple: '/apple-touch-icon.png',
  },
};

export const viewport: Viewport = {
  themeColor: '#4f46e5',
  viewportFit: 'cover',
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const [locale, t] = await Promise.all([getLocale(), getTranslations('nav')]);

  return (
    <html lang={locale}>
      <body className="antialiased bg-background pb-mobile-nav-clearance sm:pb-safe-bottom">
        <NextIntlClientProvider>
          <Providers>
            <FamilySwitchProvider enabled={familyListsEnabled()}>
              <PwaRegister />
              <header className="fixed top-0 left-0 right-0 h-safe-header pt-safe-header bg-white/50 backdrop-blur-md z-40 px-safe-4 flex items-center justify-between border-b border-border/50 sm:sticky">
                <Link
                  href="/"
                  aria-label={t('home')}
                  className="flex items-center gap-2 cursor-pointer"
                >
                  <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                    <Home className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <span className="font-heading font-bold text-xl tracking-tight hidden min-[420px]:block">
                    ClickMoji
                  </span>
                </Link>
                <UserMenu />
              </header>
              <main className="pt-safe-main sm:pt-20 px-safe-4 max-w-7xl mx-auto min-h-screen">
                <OwnVariantsSwitchProvider enabled={ownVariantsEnabled()}>
                  {children}
                </OwnVariantsSwitchProvider>
              </main>
              <SiteFooter />
              <MobileNav />
            </FamilySwitchProvider>
          </Providers>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
