'use client';

import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { X } from 'lucide-react';
import Modal, { ModalBody } from '@/components/ui/Modal';
import { cn } from '@/lib/utils';

interface AccountSheetProps {
  title: string;
  onClose: () => void;
  /** A request is running: every way to close the sheet waits for its answer. */
  busy?: boolean;
  /** Names what the sheet shows, when it can show something else in the same place. */
  view?: string;
  /** The view brings its own scrolled body, and a footer. */
  bare?: boolean;
  children: ReactNode;
}

// What each sheet of the account page has in common: the title, the cross and one scrolled body.
// The buttons are in the body and not in a fixed footer, so that with large text or an open
// keyboard they do not take the place of the fields. A sheet keeps what is typed in its own
// state and is unmounted when it closes; that is what drops the text and the error.
export default function AccountSheet({
  title,
  onClose,
  busy = false,
  view,
  bare = false,
  children,
}: AccountSheetProps) {
  const tCommon = useTranslations('common');
  const crossRef = useRef<HTMLButtonElement>(null);
  // The control that changed the view is gone, and the focus must not leave the sheet with it.
  const shownView = useRef(view);
  useEffect(() => {
    if (shownView.current === view) return;
    shownView.current = view;
    crossRef.current?.focus();
  }, [view]);

  return (
    <Modal
      label={title}
      onClose={onClose}
      closeDisabled={busy}
      sheet
      className="rounded-t-[28px] sm:max-w-md sm:rounded-[28px]"
    >
      {/* The margins and the cross are in px: with large text they would take the width of the title. */}
      <div className="wrap-long-words flex shrink-0 items-center justify-between gap-[12px] px-[20px] pb-2 pt-4">
        <h2 className="min-w-0 font-heading text-[1.375rem] font-bold leading-tight text-foreground">
          {title}
        </h2>
        <button
          ref={crossRef}
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label={tCommon('close')}
          className="flex size-[44px] shrink-0 items-center justify-center rounded-full bg-slate-100 text-foreground transition-colors hover:bg-slate-200 disabled:opacity-50"
        >
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      {bare ? (
        children
      ) : (
        // Another view starts at its top, not where the previous one was scrolled to.
        <ModalBody key={view} className="wrap-long-words pb-safe-4 px-[20px] pt-2">
          {children}
        </ModalBody>
      )}
    </Modal>
  );
}

const BUTTON_TONES = {
  primary: 'bg-primary text-primary-foreground hover:bg-primary/90',
  light: 'bg-primary/10 text-primary hover:bg-primary/15',
  danger: 'bg-red-700 text-white hover:bg-red-800',
  plain: 'text-muted-foreground hover:text-foreground',
};

export function SheetButton({
  tone = 'primary',
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: keyof typeof BUTTON_TONES }) {
  return (
    <button
      type="button"
      className={cn(
        'flex min-h-12 w-full items-center justify-center gap-2.5 rounded-2xl px-3 py-3 text-[1.0625rem] font-bold leading-tight transition-colors disabled:opacity-50',
        BUTTON_TONES[tone],
        className
      )}
      {...props}
    />
  );
}

export const sheetInputClassName =
  'block w-full rounded-[14px] border border-slate-400 bg-white px-3.5 py-3 text-base font-medium text-foreground focus:border-transparent focus:outline-none focus:ring-2 focus:ring-primary';

export function SheetError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">
      {children}
    </p>
  );
}
