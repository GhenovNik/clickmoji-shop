'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { ProductImage } from '@/components/ui/ProductImage';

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

/** Another route that takes the same two steps, for products that are not the person's own. */
export type PicturePlace = {
  url: string;
  headers?: Record<string, string>;
  /** Called with the body of a refusal; the text of it is shown here anyway. */
  onRefusal?: (answer: unknown) => void;
};

const OWN_PICTURES: PicturePlace = { url: PENDING_EMOJI_API };

export function PendingEmojiActions({
  offer,
  productId,
  name,
  preview,
  place = OWN_PICTURES,
  onSaved,
}: {
  offer: PendingEmojiOffer;
  productId: string;
  name: string;
  preview?: Preview;
  place?: PicturePlace;
  onSaved?: () => void;
}) {
  const t = useTranslations('common.pendingEmoji');
  const [branded, setBranded] = useState(false);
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
      const response = await fetch(place.url, {
        method,
        headers: { 'Content-Type': 'application/json', ...place.headers },
        body: JSON.stringify({
          scope: offer.scope,
          productId,
          ...(method === 'POST' && branded && { branded }),
        }),
      });
      const data = await response.json();
      if (!response.ok || typeof data.imageUrl !== 'string') {
        place.onRefusal?.(data);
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
          <ProductImage src={imageUrl} alt={name} size={56} className="h-14 w-14" unoptimized />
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
          {offer.available && offer.scope && !preview?.attempted && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={branded}
                disabled={busy}
                onChange={(event) => setBranded(event.target.checked)}
              />
              {t('branded')}
            </label>
          )}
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
