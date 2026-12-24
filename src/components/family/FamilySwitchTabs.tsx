'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useFamily } from '@/hooks/family/useFamily';
import { FAMILY_LISTS_PATH } from '@/lib/family/protocol';
import { cn } from '@/lib/utils';

const TABS = [
  { view: 'personal', href: '/lists' },
  { view: 'family', href: FAMILY_LISTS_PATH },
] as const;

/** "Personal / Family" on the lists page. Only a member of a family has it. */
export default function FamilySwitchTabs({ current }: { current: 'personal' | 'family' }) {
  const t = useTranslations('family.lists');
  const { family } = useFamily();
  if (!family) return null;

  return (
    <nav
      aria-label={t('switchLabel')}
      className="mb-6 flex max-w-sm flex-wrap rounded-xl border border-slate-200/80 bg-white/90 p-1 shadow-sm"
    >
      {TABS.map(({ view, href }) => (
        <Link
          key={view}
          href={href}
          aria-current={view === current ? 'page' : undefined}
          className={cn(
            'flex min-h-11 flex-1 items-center justify-center rounded-lg px-2 text-center font-semibold leading-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
            view === current ? 'bg-primary/10 text-primary' : 'text-slate-600 hover:bg-slate-50'
          )}
        >
          {t(view)}
        </Link>
      ))}
    </nav>
  );
}
