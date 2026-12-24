'use client';

import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ProductCardList } from '@/components/products/ProductCardList';
import { draftName } from '@/lib/catalog-name';
import { parseImportLine } from '@/lib/import-lines';
import type { ImportIssue } from '@/lib/import-request';
import type { LinePart } from '@/lib/import-rows';
import type { ProductCard } from '@/lib/product-card';

/**
 * A line that was not added. `marked`: the person rejected its cards and it waits for the AI. `of`: it
 * is a product of a line and is sent with it.
 */
export type OpenLine = ImportIssue & { key: number; marked?: true; of?: LinePart };

export type LineActions = {
  onPick: (line: OpenLine, card: ProductCard) => void;
  /** "No, this is a different item" for similar cards, "create" for a draft. */
  onConfirm: (line: OpenLine) => void;
  onSplit: (line: OpenLine) => void;
  onSingle: (line: OpenLine) => void;
  onEdit: (line: OpenLine, text: string) => void;
  onSkip: (line: OpenLine) => void;
};

const action =
  'min-h-11 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-800 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50';
const quiet = 'min-h-11 text-sm text-blue-700 underline disabled:opacity-50';

/** One line that waits for the person. What may be pressed follows from the kind the server sent. */
export function ImportLineIssue({
  line,
  disabled,
  onPick,
  onConfirm,
  onSplit,
  onSingle,
  onEdit,
  onSkip,
}: LineActions & { line: OpenLine; disabled: boolean }) {
  const [edited, setEdited] = useState<string | null>(null);
  const editId = useId();
  const locale = useLocale();
  const t = useTranslations('lists.importModal');
  const tShared = useTranslations('catalog.shared');
  const { kind, draft } = line;
  const shared =
    line.divided ||
    (kind === 'split' && parseImportLine(line.text).parts.some((one) => one.shared));

  const explanation = line.marked
    ? t('waitsForParse')
    : kind === 'exact'
      ? tShared('exactExists')
      : kind === 'similar'
        ? tShared('existingCards')
        : kind === 'split'
          ? t('splitQuestion')
          : kind === 'limit'
            ? t('limitReached')
            : kind === 'unrecognized'
              ? t('unrecognizedEntry')
              : kind === 'new'
                ? ''
                : line.message || t('outcomeUnknown');

  return (
    <li className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
      <p className="font-semibold wrap-break-word text-gray-900">
        {line.text || t('unrecognizedEntry')}
      </p>
      {explanation && <p className="text-sm text-gray-700">{explanation}</p>}
      {shared && <p className="text-sm text-amber-900">{t('sharedLine')}</p>}
      {!line.marked && (
        <ProductCardList
          cards={line.cards}
          label={`${tShared('existingCards')} ${line.text}`}
          disabled={disabled}
          onPick={(card) => onPick(line, card)}
        />
      )}
      {draft && kind !== 'exact' && (
        <p className="text-sm text-gray-700">
          {tShared('newProduct', { name: draftName(draft, locale) })}
          {line.category && ` (${line.category})`}
          {line.note && ` - ${line.note}`}
        </p>
      )}
      {edited !== null && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (edited.trim()) onEdit(line, edited);
          }}
        >
          <label htmlFor={editId} className="min-w-0 flex-1 basis-40 text-sm text-gray-700">
            {t('editLabel')}
            <input
              id={editId}
              value={edited}
              onChange={(event) => setEdited(event.target.value)}
              disabled={disabled}
              autoFocus
              className="mt-1 min-h-11 w-full rounded-lg border-2 border-gray-300 bg-white px-3 text-base text-gray-900"
            />
          </label>
          <button type="submit" disabled={disabled || !edited.trim()} className={action}>
            {t('checkLine')}
          </button>
        </form>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {kind === 'similar' && !line.marked && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onConfirm(line)}
            className={action}
          >
            {tShared('notThisProduct')}
          </button>
        )}
        {kind === 'new' && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onConfirm(line)}
            className={action}
          >
            {t('createOne')}
          </button>
        )}
        {kind === 'split' && (
          <>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSplit(line)}
              className={action}
            >
              {t('splitParts')}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSingle(line)}
              className={action}
            >
              {t('splitSingle')}
            </button>
          </>
        )}
        {edited === null && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setEdited(line.text)}
            className={quiet}
          >
            {t('editLine')}
          </button>
        )}
        <button type="button" disabled={disabled} onClick={() => onSkip(line)} className={quiet}>
          {t('skipLine')}
        </button>
      </div>
    </li>
  );
}
