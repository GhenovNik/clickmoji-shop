'use client';

import { ChevronRight, type LucideIcon } from 'lucide-react';
import { openModalFromTrigger } from '@/components/ui/Modal';
import { cn } from '@/lib/utils';

// The header and the bottom navigation are fixed over the page. Without these margins a control
// that gets the focus from the keyboard can stay behind them.
export const CLEAR_OF_BARS = 'scroll-mt-20 scroll-mb-24';

/** One line of the account page that opens a sheet. */
export default function AccountRow({
  icon: Icon,
  tint,
  label,
  value,
  news,
  onOpen,
}: {
  icon: LucideIcon;
  tint: string;
  label: string;
  value?: { text: string; label: string };
  /** What waits behind the row, in a filled mark: it is not to be taken for `value`. */
  news?: { text: string; label: string };
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={openModalFromTrigger(onOpen)}
      className={cn(
        CLEAR_OF_BARS,
        'flex min-h-16 w-full items-center gap-[12px] px-[14px] py-3 text-left text-[1.0625rem] font-bold leading-tight text-foreground transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary'
      )}
    >
      <span
        className={cn('flex size-[39px] shrink-0 items-center justify-center rounded-[13px]', tint)}
      >
        <Icon size={22} aria-hidden="true" />
      </span>
      {/* With large text the numbers go below the label instead of breaking it into letters. */}
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-[12px] gap-y-1">
        <span className="min-w-0 grow">{label}</span>
        {(news || value) && (
          <span className="flex shrink-0 items-center gap-[12px]">
            {news && (
              <span className="min-w-7 rounded-full bg-primary px-2 py-1 text-center text-sm font-bold leading-tight text-primary-foreground">
                <span aria-hidden="true">{news.text}</span>
                <span className="sr-only">{news.label}</span>
              </span>
            )}
            {value && (
              <span className="text-base font-medium text-muted-foreground">
                <span aria-hidden="true">{value.text}</span>
                <span className="sr-only">{value.label}</span>
              </span>
            )}
          </span>
        )}
      </span>
      <ChevronRight size={19} className="shrink-0 text-slate-500" aria-hidden="true" />
    </button>
  );
}
