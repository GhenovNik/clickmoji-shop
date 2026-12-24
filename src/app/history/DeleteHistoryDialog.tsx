'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useQueryClient } from '@tanstack/react-query';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';
import { queryKeys } from '@/lib/query-keys';

type Props = {
  id: string;
  title: string;
  onClose: () => void;
};

export default function DeleteHistoryDialog({ id, title, onClose }: Props) {
  const t = useTranslations('history.list');
  const common = useTranslations('common');
  const client = useQueryClient();
  const [state, setState] = useState<'ready' | 'deleting' | 'failed'>('ready');
  const pending = state === 'deleting';

  async function remove() {
    setState('deleting');
    try {
      const response = await fetch(`/api/history/${id}`, { method: 'DELETE' });
      // A snapshot already removed in another tab is gone here too.
      if (!response.ok && response.status !== 404) throw new Error('History deletion failed');
      const queryKey = queryKeys.history();
      await client.cancelQueries({ queryKey });
      client.setQueryData<{ id: string }[]>(queryKey, (rows) =>
        rows?.filter((row) => row.id !== id)
      );
      // Fetch the next older snapshot when the server's 50-entry window shifts. The rows are not
      // marked as outdated: this screen has just changed them, and an emptied one stays "empty".
      void client.refetchQueries({ queryKey });
      onClose();
    } catch {
      setState('failed');
    }
  }

  return (
    <Modal
      label={t('deleteConfirm')}
      onClose={onClose}
      closeDisabled={pending}
      className="max-w-sm"
    >
      <ModalBody>
        <h2 className="text-lg font-semibold text-gray-900">{t('deleteConfirm')}</h2>
        <p className="mt-2 wrap-anywhere text-gray-700">{title}</p>
        {state === 'failed' && (
          <p role="alert" className="mt-3 text-red-700">
            {t('deleteFailed')}
          </p>
        )}
      </ModalBody>
      <ModalFooter className="flex gap-3">
        <button
          type="button"
          disabled={pending}
          onClick={onClose}
          className="flex-1 rounded-xl bg-gray-100 px-3 py-3 font-medium text-gray-800 disabled:opacity-50"
        >
          {common('cancel')}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={remove}
          className="flex-1 rounded-xl bg-red-600 px-3 py-3 font-medium text-white disabled:opacity-50"
        >
          {pending ? t('deleting') : common('delete')}
        </button>
      </ModalFooter>
    </Modal>
  );
}
