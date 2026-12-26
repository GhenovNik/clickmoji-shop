'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { useOwnVariantWrites, type ProductVariant } from '@/hooks/useOwnVariantWrites';
import type { Product } from '@/hooks/useProductSelection';
import { localizedName } from '@/lib/catalog-name';
import { ServerMessageError } from '@/lib/smart-create';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';

/** Asks before an own variant is deleted. A refusal is told in the same place. */
export default function DeleteOwnVariantDialog({
  product,
  variant,
  onClose,
}: {
  product: Product;
  variant: ProductVariant;
  onClose: (deleted: boolean) => void;
}) {
  const t = useTranslations('catalog.ownVariants');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const { remove } = useOwnVariantWrites();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function handleDelete() {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await remove(product, variant.id);
      onClose(true);
    } catch (caught) {
      setError(caught instanceof ServerMessageError ? caught.message : t('noAnswer'));
      setPending(false);
    }
  }

  return (
    <Modal
      label={t('deleteTitle')}
      onClose={() => onClose(false)}
      closeDisabled={pending}
      className="modal-panel-large-text max-w-sm"
    >
      <ModalBody className="min-h-0!">
        <h2 className="text-lg font-semibold text-gray-900">{t('deleteTitle')}</h2>
        <p className="mt-2 font-medium text-gray-900">{localizedName(variant, locale)}</p>
        <p className="mt-2 text-gray-700">
          {t('deleteHint', { product: localizedName(product, locale) })}
        </p>
        {error && (
          <p role="alert" className="mt-3 text-red-700">
            {error}
          </p>
        )}
      </ModalBody>
      <ModalFooter className="flex flex-wrap gap-3">
        <button
          type="button"
          disabled={pending}
          onClick={() => onClose(false)}
          className="flex-[1_1_7rem] rounded-xl bg-gray-100 px-3 py-3 font-medium text-gray-800 disabled:opacity-50"
        >
          {tCommon('cancel')}
        </button>
        <button
          type="button"
          // Not `disabled`: it keeps the focus in the window until the answer.
          aria-disabled={pending}
          onClick={handleDelete}
          className="flex-[1_1_7rem] rounded-xl bg-red-600 px-3 py-3 font-medium text-white aria-disabled:opacity-50"
        >
          {pending ? t('deleting') : tCommon('delete')}
        </button>
      </ModalFooter>
    </Modal>
  );
}
