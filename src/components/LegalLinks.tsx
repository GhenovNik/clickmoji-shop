'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

type LegalLinksProps = {
  className?: string;
  linkClassName?: string;
};

// 44px to touch around a line of text; the negative margin keeps the line where it was. Only links
// that wrap stand further apart (`gap-y-7`), so that their areas do not overlap.
const LINK =
  '-my-3.5 sm:-my-3 inline-flex min-h-11 min-w-11 items-center justify-center text-muted-foreground hover:text-foreground underline-offset-4 hover:underline transition-colors';

export default function LegalLinks({ className, linkClassName }: LegalLinksProps) {
  const t = useTranslations('legal.links');

  return (
    <div
      className={cn('flex flex-wrap items-center gap-x-3 gap-y-7 text-xs sm:text-sm', className)}
    >
      <Link href="/terms" className={cn(LINK, linkClassName)}>
        {t('terms')}
      </Link>
      <span aria-hidden="true" className="text-muted-foreground/60">
        {t('separator')}
      </span>
      <Link href="/privacy" className={cn(LINK, linkClassName)}>
        {t('privacy')}
      </Link>
    </div>
  );
}
