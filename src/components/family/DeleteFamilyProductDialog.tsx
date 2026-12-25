'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';
import { useFamilyErrorText } from '@/hooks/family/useFamily';

/** Asks before a product disappears for the whole family. A refusal is told in the same place. */
export default function DeleteFamilyProductDialog({
  name,
  onDelete,
  onClose,
}: {
  name: string;
  onDelete: () => Promise<void>;
  onClose: (deleted: boolean) => void;
}) {
  const t = useTranslations('family.product');
  const common = useTranslations('common');
  const errorText = useFamilyErrorText();
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<unknown>(null);

  async function remove() {
    if (pending) return;
    setPending(true);
    setRefusal(null);
    try {
      await onDelete();
      onClose(true);
    } catch (error) {
      setRefusal(error);
      setPending(false);
    }
  }

  return (
    <Modal
      label={t('deleteTitle')}
      onClose={() => onClose(false)}
      closeDisabled={pending}
      className="max-w-sm"
    >
      <ModalBody>
        <h2 className="text-lg font-semibold text-gray-900">{t('deleteTitle')}</h2>
        <p className="mt-2 font-medium wrap-anywhere text-gray-900">{name}</p>
        <p className="mt-2 wrap-anywhere text-gray-700">{t('deleteHint')}</p>
        {refusal !== null && (
          <p role="alert" className="mt-3 text-red-700">
            {errorText(refusal)}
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
          {common('cancel')}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={remove}
          className="flex-[1_1_7rem] rounded-xl bg-red-600 px-3 py-3 font-medium text-white disabled:opacity-50"
        >
          {pending ? t('deleting') : common('delete')}
        </button>
      </ModalFooter>
    </Modal>
  );
}
