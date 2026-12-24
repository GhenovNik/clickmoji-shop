'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Link2, Share2 } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { canonicalOrigin } from '@/lib/canonical-origin';
import AccountSheet, { SheetButton } from './AccountSheet';

type ShareResult = 'copied' | 'manual' | 'failed';

/**
 * The public address of the application and nothing else: not the address of the open page, which
 * may name a list, and no account data. The code is drawn here, without a request.
 */
export default function ShareSheet({ onClose }: { onClose: () => void }) {
  const t = useTranslations('account.share');
  const tMenu = useTranslations('account.menu');
  const address = canonicalOrigin();
  const [result, setResult] = useState<ShareResult | null>(null);
  const addressRef = useRef<HTMLParagraphElement>(null);
  // The sheet opens on a press only, so it is never rendered on the server.
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  // The address is already selected when it appears: the copy key or the menu is enough.
  useEffect(() => {
    if (result === 'manual' && addressRef.current) {
      window.getSelection()?.selectAllChildren(addressRef.current);
      addressRef.current.scrollIntoView?.({ block: 'nearest' });
    }
  }, [result]);

  async function handleShare() {
    setResult(null);
    try {
      await navigator.share({ title: 'ClickMoji', url: address });
    } catch (error) {
      // The person closed the system menu.
      if ((error as { name?: unknown } | null)?.name === 'AbortError') return;
      setResult('failed');
    }
  }

  async function handleCopy() {
    try {
      // Without HTTPS there is no clipboard at all; that is the same refusal for the person.
      await navigator.clipboard.writeText(address);
      setResult('copied');
    } catch {
      setResult('manual');
    }
  }

  return (
    <AccountSheet title={tMenu('share')} onClose={onClose}>
      <div className="space-y-3 text-center">
        <p className="text-muted-foreground">{t('description')}</p>
        <QRCodeSVG
          value={address}
          size={224}
          level="M"
          marginSize={4}
          title={t('qrLabel', { url: address })}
          className="mx-auto h-auto max-w-full"
        />
        <p className="text-[0.9375rem] text-muted-foreground">{t('privacy')}</p>
        <div className="space-y-2.5">
          {canShare && (
            <SheetButton onClick={handleShare}>
              <Share2 className="size-5 shrink-0" aria-hidden="true" />
              {t('native')}
            </SheetButton>
          )}
          <SheetButton tone={canShare ? 'light' : 'primary'} onClick={handleCopy}>
            <Link2 className="size-5 shrink-0" aria-hidden="true" />
            {t('copy')}
          </SheetButton>
        </div>
        <div role="status" className="text-[0.9375rem]">
          {result === 'copied' && <p className="font-semibold text-green-800">{t('copied')}</p>}
          {result === 'failed' && <p className="text-red-700">{t('failed')}</p>}
          {result === 'manual' && (
            <>
              <p className="text-muted-foreground">{t('manual')}</p>
              <p
                ref={addressRef}
                data-testid="share-address"
                className="mt-1 select-all rounded-xl bg-slate-100 px-3 py-2.5 font-semibold [overflow-wrap:anywhere]"
              >
                {address}
              </p>
            </>
          )}
        </div>
      </div>
    </AccountSheet>
  );
}
