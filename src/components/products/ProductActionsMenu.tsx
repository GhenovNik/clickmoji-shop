'use client';

import { Star } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import type { Product } from '@/hooks/useProductSelection';
import { localizedName } from '@/lib/catalog-name';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';

const actionClassName =
  'flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border px-4 py-3 font-semibold text-gray-700 hover:bg-gray-50';

/** What can be done with a product besides choosing it. A long press and the button "⋯" open it. */
export default function ProductActionsMenu({
  product,
  isFavorite,
  onAddVariant,
  onToggleFavorite,
  onClose,
}: {
  product: Product;
  isFavorite: boolean;
  onAddVariant: () => void;
  onToggleFavorite: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('catalog');
  const tCommon = useTranslations('common');
  const name = localizedName(product, useLocale());

  return (
    <Modal label={name} onClose={onClose} sheet className="modal-panel-large-text sm:max-w-md">
      <div className="modal-header">
        <h2 className="text-lg font-bold text-gray-900">{name}</h2>
      </div>
      <ModalBody className="min-h-0! space-y-3">
        <button type="button" onClick={onAddVariant} className={actionClassName}>
          {t('ownVariants.addVariant')}
        </button>
        <button type="button" onClick={onToggleFavorite} className={actionClassName}>
          <Star
            className={`size-5 shrink-0 text-yellow-500 ${isFavorite ? 'fill-yellow-400' : ''}`}
            aria-hidden="true"
          />
          {t(isFavorite ? 'shared.removeFavorite' : 'shared.addFavorite')}
        </button>
      </ModalBody>
      <ModalFooter>
        <button type="button" onClick={onClose} className={actionClassName}>
          {tCommon('cancel')}
        </button>
      </ModalFooter>
    </Modal>
  );
}
