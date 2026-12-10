'use client';

import { useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';

export const PENDING_EMOJI_API = '/api/admin/products/pending-emoji';

type Preview = { imageUrl?: string; attempted?: true };

const actionClass = 'rounded bg-blue-600 px-3 py-2 text-white disabled:opacity-50';

function Unavailable({ reason }: { reason: PendingEmojiOffer['reason'] }) {
  const t = useTranslations('common.pendingEmoji');
  return (
    <span className="text-sm text-gray-700">
      {t(reason === 'scope' ? 'unavailable' : 'providerUnavailable')}
    </span>
  );
}

export function PendingEmojiLink({
  offer,
  onClick,
}: {
  offer: PendingEmojiOffer;
  onClick?: () => void;
}) {
  const t = useTranslations('common.pendingEmoji');
  if (offer.scope && offer.available) {
    return (
      <Link
        className={actionClass}
        href={`/admin/products?emojiScope=${encodeURIComponent(offer.scope)}`}
        onClick={onClick}
      >
        {t('generate')}
      </Link>
    );
  }
  return (
    <>
      <button type="button" className={actionClass} disabled>
        {t('generate')}
      </button>
      <Unavailable reason={offer.reason} />
    </>
  );
}

export function PendingEmojiActions({
  offer,
  productId,
  name,
  preview,
  onSaved,
}: {
  offer: PendingEmojiOffer;
  productId: string;
  name: string;
  preview?: Preview;
  onSaved?: () => void;
}) {
  const t = useTranslations('common.pendingEmoji');
  const [generated, setGenerated] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const imageUrl = generated ?? preview?.imageUrl;

  const submit = async (method: 'POST' | 'PUT') => {
    if (!offer.scope || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(PENDING_EMOJI_API, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: offer.scope, productId }),
      });
      const data = await response.json();
      if (!response.ok || typeof data.imageUrl !== 'string') {
        setError(typeof data.error === 'string' ? data.error : t('requestFailed'));
        return;
      }
      if (method === 'POST') setGenerated(data.imageUrl);
      else {
        setSaved(true);
        onSaved?.();
      }
    } catch {
      setError(t('requestFailed'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  if (saved) return <p role="status">{t('saved')}</p>;

  return (
    <div className="flex flex-wrap items-center gap-3">
      {imageUrl ? (
        <>
          <Image src={imageUrl} alt={name} width={56} height={56} unoptimized />
          <button
            type="button"
            className={actionClass}
            disabled={busy}
            onClick={() => void submit('PUT')}
          >
            {t('save')}
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className={actionClass}
            disabled={busy || !offer.available || !offer.scope || preview?.attempted}
            onClick={() => void submit('POST')}
          >
            {t(busy ? 'generating' : 'generate')}
          </button>
          {!offer.available && <Unavailable reason={offer.reason} />}
          {preview?.attempted && <span className="text-sm text-gray-700">{t('attempted')}</span>}
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
