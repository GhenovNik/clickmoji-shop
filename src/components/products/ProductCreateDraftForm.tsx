'use client';

import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import type { CatalogCategory } from '@/hooks/useCatalogCategories';
import { draftName, localizedName, namePair, namesOf } from '@/lib/catalog-name';
import type { ProductDraft } from '@/lib/product-choice';
import type { ProposedProductDraft } from '@/lib/smart-create';
import { nameKey } from '@/lib/product-words';
import type { CatalogLocale } from '@/lib/product-image';

export interface ProductCreateDraftFormProps {
  /** The query text the proposal was requested for. */
  initialName: string;
  /** The server's proposed draft for `initialName`. */
  draft: ProposedProductDraft;
  /** Categories from the existing catalogue source, if loaded. */
  categories: Pick<CatalogCategory, 'id' | 'name' | 'nameEn' | 'nameEs'>[];
  /** True while categories are being fetched. */
  categoriesLoading?: boolean;
  /** Fallback category label when `categories` does not contain `draft.categoryId`. */
  fallbackCategoryName?: string;
  /** Whether to render the name input inside this form (false when the parent already owns it). */
  showNameInput?: boolean;
  /** Where the product will be saved, when that is not the person's own catalogue. */
  catalogueNote?: string;
  /** Optional override for the confirm button label. */
  confirmLabel?: string;
  /** Busy state while confirming or requesting a fresh proposal. */
  busy?: boolean;
  /** Called when the person confirms the shown draft (with the possibly changed category). */
  onConfirm: (draft: ProductDraft) => void;
  /** Called when the person edits the name and asks for a fresh proposal for the new name. */
  onRequestDraft: (name: string) => void;
  /** Called when the person cancels or closes the form. */
  onCancel: () => void;
}

const primaryButtonClass =
  'flex-1 rounded-lg bg-gradient-to-r from-purple-500 to-indigo-600 px-4 py-2 text-sm font-semibold text-white transition-all hover:from-purple-600 hover:to-indigo-700 disabled:cursor-not-allowed disabled:opacity-50';
const secondaryButtonClass =
  'flex-1 rounded-lg border-2 border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50';

/**
 * Confirmation form for a proposed product draft. Uses a group container rather than a <form> so
 * it can be embedded inside existing forms (such as AddProductModal) without nesting.
 */
export function ProductCreateDraftForm({
  initialName,
  draft,
  categories,
  categoriesLoading = false,
  fallbackCategoryName,
  showNameInput = true,
  catalogueNote,
  confirmLabel,
  busy = false,
  onConfirm,
  onRequestDraft,
  onCancel,
}: ProductCreateDraftFormProps) {
  const t = useTranslations('catalog');
  const locale = useLocale() as CatalogLocale;
  const titleId = useId();
  const nameInputId = useId();
  const categorySelectId = useId();

  const [name, setName] = useState(initialName);
  const [categoryId, setCategoryId] = useState(draft.categoryId ?? '');

  const trimmedName = name.trim();
  const isDraftCurrent = trimmedName.length > 0 && nameKey(trimmedName) === nameKey(initialName);
  const draftCategoryId = draft.categoryId;
  const hasDraftCategory =
    !!draftCategoryId && categories.some((category) => category.id === draftCategoryId);
  const categoryOptions =
    !draftCategoryId || hasDraftCategory
      ? categories
      : [
          {
            id: draftCategoryId,
            name: fallbackCategoryName ?? draftCategoryId,
            nameEn: fallbackCategoryName ?? draftCategoryId,
            nameEs: fallbackCategoryName ?? draftCategoryId,
          },
          ...categories,
        ];
  const proposedLabel = draftName(draft, locale);
  const { secondary: secondaryName } = namePair(
    namesOf({ name: draft.nameRu, nameEn: draft.nameEn, nameEs: draft.nameEs }),
    locale
  );

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      className="space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700"
    >
      <p id={titleId} className="font-semibold text-gray-900">
        {t('createForm.title')}
      </p>

      {showNameInput && (
        <div>
          <label htmlFor={nameInputId} className="mb-1 block text-xs font-medium text-gray-700">
            {t('createForm.nameLabel')}
          </label>
          <input
            id={nameInputId}
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={busy}
            className="w-full rounded-lg border-2 border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none disabled:opacity-50"
          />
        </div>
      )}

      {isDraftCurrent ? (
        <div className="space-y-0.5 text-xs text-gray-600">
          <p>{t('shared.newProduct', { name: proposedLabel })}</p>
          {secondaryName && (
            <p lang="en" className="text-gray-500">
              {secondaryName}
            </p>
          )}
        </div>
      ) : (
        <p role="status" className="text-xs text-amber-700">
          {t('createForm.nameChanged')}
        </p>
      )}

      <div>
        <label htmlFor={categorySelectId} className="mb-1 block text-xs font-medium text-gray-700">
          {t('createForm.categoryLabel')}
        </label>
        <select
          id={categorySelectId}
          value={categoryId}
          onChange={(event) => setCategoryId(event.target.value)}
          disabled={busy || !isDraftCurrent}
          className="w-full rounded-lg border-2 border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none disabled:opacity-50"
        >
          {!draftCategoryId && <option value="">{t('createForm.categoryPlaceholder')}</option>}
          {categoryOptions.map((category) => (
            <option key={category.id} value={category.id}>
              {localizedName(category, locale)}
            </option>
          ))}
        </select>
        {categoriesLoading && categories.length === 0 && (
          <p className="mt-1 text-xs text-gray-500">{t('createForm.loadingCategories')}</p>
        )}
      </div>

      {catalogueNote && <p className="wrap-anywhere text-gray-900">{catalogueNote}</p>}

      <div className="flex flex-col-reverse gap-2 sm:flex-row">
        <button type="button" onClick={onCancel} disabled={busy} className={secondaryButtonClass}>
          {t('createForm.cancel')}
        </button>
        {isDraftCurrent ? (
          <button
            type="button"
            onClick={() => {
              if (!categoryId) return;
              const { nameRu, nameEn, nameEs } = draft;
              onConfirm({ nameRu, nameEn, categoryId, ...(nameEs && { nameEs }) });
            }}
            disabled={busy || !categoryId}
            className={primaryButtonClass}
          >
            {confirmLabel ?? t('createForm.confirm')}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onRequestDraft(trimmedName)}
            disabled={busy || !trimmedName}
            className={primaryButtonClass}
          >
            {t('createForm.updateProposal')}
          </button>
        )}
      </div>
    </div>
  );
}
