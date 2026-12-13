'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { localizedName } from '@/lib/catalog-name';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { PendingEmojiActions } from './PendingEmojiActions';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';

interface AddProductModalProps {
  categoryId: string;
  categoryName: string;
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (product: SmartCreateProduct) => void;
}

type SmartCreateProduct = {
  id: string;
  name: string;
  emoji: string;
  nameEn?: string | null;
  categoryId?: string;
  isCustom?: boolean;
  imageUrl?: string | null;
};

export default function AddProductModal({
  categoryId,
  categoryName,
  isOpen,
  onClose,
  onSuccess,
}: AddProductModalProps) {
  const [productName, setProductName] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [emojiTarget, setEmojiTarget] = useState<{
    offer: PendingEmojiOffer;
    id: string;
    name: string;
  } | null>(null);
  const createPending = useRef(false);
  const router = useRouter();
  const t = useTranslations('catalog');
  const tCommon = useTranslations('common');
  const locale = useLocale();

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (createPending.current) return;
    setError('');
    setStatus('');
    setEmojiTarget(null);

    if (!productName.trim()) {
      setError(t('addProduct.nameRequired'));
      return;
    }

    createPending.current = true;
    setIsCreating(true);

    try {
      const res = await fetch('/api/products/smart-create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: productName.trim(),
          categoryId,
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || t('addProduct.createFailed'));
      }

      const createdName = localizedName(data.product, locale);
      if (data.exists) {
        setStatus(t('addProduct.exists', { name: createdName }));
      } else {
        const message = `${t('addProduct.created', { name: createdName })} ${data.product.emoji}`;
        if (data.emojiOffer)
          setEmojiTarget({ offer: data.emojiOffer, id: data.product.id, name: createdName });
        // The model's own `reasoning` is free English text whatever the interface language, so it
        // stays a diagnostic field of the response and is not shown to the shopper.
        setStatus(message);
      }

      setProductName('');
      // The catalog write has completed. Consumer/cache/navigation housekeeping cannot
      // relabel it as a failed create and encourage a second create request.
      try {
        void Promise.resolve(onSuccess?.(data.product)).catch((error: unknown) => {
          console.error('Error refreshing created product:', error);
        });
      } catch (error) {
        console.error('Error refreshing created product:', error);
      }
      try {
        router.refresh();
      } catch (error) {
        console.error('Error refreshing catalog:', error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('addProduct.genericError'));
    } finally {
      createPending.current = false;
      setIsCreating(false);
    }
  };

  const handleClose = () => {
    setProductName('');
    setError('');
    setStatus('');
    setEmojiTarget(null);
    onClose();
  };

  return (
    <Modal
      label={t('addProduct.title')}
      onClose={handleClose}
      closeDisabled={isCreating}
      className="max-w-md"
    >
      <div className="modal-header flex justify-between items-center">
        <h2 className="text-2xl font-bold text-gray-900">{t('addProduct.title')}</h2>
        <button
          onClick={handleClose}
          disabled={isCreating}
          aria-label={tCommon('close')}
          className="text-gray-400 hover:text-gray-600 text-2xl leading-none"
        >
          ×
        </button>
      </div>

      <form onSubmit={handleSubmit} className="modal-form">
        <ModalBody>
          <p className="text-gray-600 mb-4">
            {t.rich('addProduct.category', {
              category: categoryName,
              name: (chunks) => <span className="font-semibold">{chunks}</span>,
            })}
          </p>

          <div className="mb-4">
            <label htmlFor="productName" className="block text-sm font-medium text-gray-700 mb-2">
              {t('addProduct.nameLabel')}
            </label>
            <input
              type="text"
              id="productName"
              value={productName}
              onChange={(e) => setProductName(e.target.value)}
              placeholder={t('addProduct.namePlaceholder')}
              className="w-full px-4 py-3 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-gray-900"
              autoFocus
              disabled={isCreating}
            />
            {error && (
              <p role="alert" className="text-red-500 text-sm mt-2">
                {error}
              </p>
            )}
            {status && (
              <p
                role="status"
                className="bg-green-50 border border-green-200 rounded-lg p-4 text-green-800 text-sm mt-2"
              >
                {status}
              </p>
            )}
          </div>

          {emojiTarget && (
            <PendingEmojiActions
              key={emojiTarget.id}
              offer={emojiTarget.offer}
              productId={emojiTarget.id}
              name={emojiTarget.name}
              onSaved={() => router.refresh()}
            />
          )}

          <div className="bg-gradient-to-r from-purple-50 to-indigo-50 rounded-lg p-4 mb-4">
            <p className="text-sm font-semibold text-gray-800 mb-2 flex items-center gap-2">
              <span>✨</span>
              <span>{t('addProduct.smartTitle')}</span>
            </p>
            <ul className="text-xs text-gray-600 space-y-1 ml-6">
              <li>• {t('addProduct.smartCategory')}</li>
              <li>• {t('addProduct.smartEmoji')}</li>
            </ul>
          </div>
        </ModalBody>
        <ModalFooter className="flex gap-3">
          <button
            type="button"
            onClick={handleClose}
            disabled={isCreating}
            className="flex-1 px-4 py-3 border-2 border-gray-300 text-gray-700 rounded-lg font-semibold hover:bg-gray-50 transition-colors disabled:opacity-50"
          >
            {tCommon('cancel')}
          </button>
          <button
            type="submit"
            disabled={isCreating || !productName.trim()}
            className="flex-1 px-4 py-3 bg-gradient-to-r from-purple-500 to-indigo-600 hover:from-purple-600 hover:to-indigo-700 text-white rounded-lg font-semibold transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {isCreating ? (
              <>
                <span className="animate-spin">⏳</span>
                <span>{t('addProduct.creating')}</span>
              </>
            ) : (
              <>
                <span>✨</span>
                <span>{t('addProduct.create')}</span>
              </>
            )}
          </button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
