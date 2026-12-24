'use client';

import { TriangleAlert } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useRef, useState, type RefObject } from 'react';
import { useLineDivision } from '@/hooks/useLineDivision';
import { importLineAt, noteFor, type ImportPart } from '@/lib/import-lines';
import { rowNote, rowParts, type PreviewRow, type ShownRow } from '@/lib/import-rows';
import { cardName, type ProductCard } from '@/lib/product-card';
import { ImportLineHints } from './ImportLineHints';

type RowActions = {
  onChange: (key: number, change: Partial<PreviewRow>) => void;
  onDivide: (row: ShownRow, taken?: { part: number; card: ProductCard }) => void;
};

const quiet = 'min-h-11 text-sm text-blue-700 underline disabled:opacity-50';

/** The lines of the text as they were read, before anything is sent (AGE-2096, FR-1..FR-3). */
export function ImportPreview({
  rows,
  selected,
  onlyIngredients,
  disabled,
  heading,
  onOnlyIngredients,
  onBack,
  ...actions
}: RowActions & {
  rows: ShownRow[];
  selected: number;
  onlyIngredients: boolean;
  disabled: boolean;
  heading: RefObject<HTMLParagraphElement | null>;
  onOnlyIngredients: (on: boolean) => void;
  onBack: () => void;
}) {
  const t = useTranslations('lists.importModal');
  const switchId = useId();
  return (
    <>
      <div>
        <p ref={heading} tabIndex={-1} className="font-semibold text-gray-900 focus:outline-none">
          {t('previewTitle')}
        </p>
        <button type="button" onClick={onBack} disabled={disabled} className={quiet}>
          {t('backToText')}
        </button>
      </div>
      <label className="flex min-h-11 items-center gap-3 rounded-lg border-2 border-gray-200 px-3 py-2">
        <input
          type="checkbox"
          role="switch"
          checked={onlyIngredients}
          disabled={disabled}
          aria-labelledby={`${switchId}-name`}
          aria-describedby={`${switchId}-hint`}
          onChange={(event) => onOnlyIngredients(event.target.checked)}
          className="size-5 shrink-0 accent-indigo-600"
        />
        <span className="min-w-0">
          <span id={`${switchId}-name`} className="block font-semibold text-gray-900">
            {t('onlyIngredients')}
          </span>
          <span id={`${switchId}-hint`} className="block text-sm text-gray-600">
            {t('onlyIngredientsHint')}
          </span>
        </span>
      </label>
      <p role="status" className="text-sm text-gray-700">
        {t('previewCount', { count: selected, total: rows.length })}
      </p>
      <ul className="space-y-2">
        {rows.map((row) => (
          <Row key={row.key} row={row} disabled={disabled} {...actions} />
        ))}
      </ul>
    </>
  );
}

function Row({
  row,
  disabled,
  onChange,
  onDivide,
}: RowActions & { row: ShownRow; disabled: boolean }) {
  const [editing, setEditing] = useState(false);
  const [caret, setCaret] = useState(0);
  const editButton = useRef<HTMLButtonElement>(null);
  const editId = useId();
  const locale = useLocale();
  const t = useTranslations('lists.importModal');
  const tShared = useTranslations('catalog.shared');
  const { key, line, out, single, bare, unnamed } = row;
  const open = editing && (!out || unnamed);
  const read = rowParts(row);
  // A line with several names is one product when the catalog has all of it, as for the import.
  const divisible = !out && read.length > 1;
  const division = useLineDivision(divisible ? line : null);
  const whole = division.status === 'whole';
  const parts = whole && line ? [line] : read;
  const known = whole ? division.card : row.card;
  const shared = !out && parts.some((part) => part.shared);
  const label = parts.map(({ name }) => name).join(', ') || row.source;

  const stopEditing = () => {
    setEditing(false);
    // An emptied row is a row left out; its text comes back with it.
    if (!line && !unnamed) onChange(key, { text: row.source, decided: 'out', card: undefined });
    editButton.current?.focus({ preventScroll: true });
  };

  return (
    <li
      className={`rounded-lg border px-3 pt-2.5 ${bare ? 'pb-2.5' : 'pb-0.5'} ${
        out
          ? 'border-dashed border-gray-300 bg-gray-50'
          : row.check || shared
            ? 'border-amber-300 bg-amber-50'
            : 'border-gray-200 bg-white'
      }`}
    >
      {out ? (
        <p className="wrap-break-word text-gray-600">
          <span className="line-through">{row.text}</span>{' '}
          <span className="text-sm">({t('leftOut')})</span>
        </p>
      ) : (
        <div className="space-y-1">
          {parts.map((part, index) => (
            <PartText
              key={index}
              part={part}
              name={known ? cardName(known, locale) : part.name}
              card={known}
            />
          ))}
          {known && <p className="text-sm text-green-800">{t('fromCatalog')}</p>}
          {division.status === 'checking' && (
            <p className="text-sm text-gray-600">{t('divisionChecking')}</p>
          )}
          {division.status === 'failed' && (
            <p className="text-sm text-amber-900">
              {t('divisionUnknown')}{' '}
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  division.retry();
                  // The button goes away while the catalog is asked.
                  editButton.current?.focus({ preventScroll: true });
                }}
                aria-label={`${tShared('searchRetry')}: ${label}`}
                className={quiet}
              >
                {tShared('searchRetry')}
              </button>
            </p>
          )}
        </div>
      )}
      {(row.check || shared) && (
        <p className="mt-1 flex items-start gap-1.5 text-sm text-amber-900">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 wrap-break-word">
            {unnamed
              ? t('noProduct')
              : shared
                ? t('sharedLine')
                : t('checkRow', { text: row.source })}
          </span>
        </p>
      )}
      {open && (
        <div className="mt-2">
          <label htmlFor={editId} className="block text-sm text-gray-700">
            {t('editLabel')}
          </label>
          <input
            id={editId}
            value={row.text}
            disabled={disabled}
            autoFocus
            onChange={(event) => {
              setCaret(event.target.selectionStart ?? 0);
              // Another text is another product: the card and "one item" were about the former one.
              onChange(key, {
                text: event.target.value,
                of: undefined,
                decided: 'in',
                card: undefined,
                single: undefined,
              });
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
            onKeyDown={(event) => {
              // Enter ends the editing; it must not confirm the whole list.
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              stopEditing();
            }}
            className="mt-1 min-h-11 w-full rounded-lg border-2 border-gray-300 bg-white px-3 text-base text-gray-900"
          />
          <ImportLineHints
            place={importLineAt(row.text, caret)}
            disabled={disabled}
            onPick={(taken, part) => {
              if (part !== undefined) return onDivide(row, { part, card: taken });
              onChange(key, { card: taken, decided: 'in' });
              setEditing(false);
              editButton.current?.focus({ preventScroll: true });
            }}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4">
        {(!out || unnamed) && (
          <button
            ref={editButton}
            type="button"
            disabled={disabled}
            onClick={() => (open ? stopEditing() : setEditing(true))}
            aria-label={`${t(open ? 'editDone' : 'editRow')}: ${label}`}
            className={quiet}
          >
            {t(open ? 'editDone' : 'editRow')}
          </button>
        )}
        {!out && row.card && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange(key, { card: undefined })}
            aria-label={`${t('withoutCard')}: ${label}`}
            className={quiet}
          >
            {t('withoutCard')}
          </button>
        )}
        {divisible && (
          <>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onDivide(row)}
              aria-label={`${t('splitParts')}: ${label}`}
              className={quiet}
            >
              {t('splitParts')}
            </button>
            {!whole && (
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange(key, { single: true, decided: 'in' })}
                aria-label={`${t('splitSingle')}: ${label}`}
                className={quiet}
              >
                {t('splitSingle')}
              </button>
            )}
          </>
        )}
        {/* One button for both, so that keyboard focus stays on the row. */}
        {!bare && !unnamed && (
          <button
            key="keep"
            type="button"
            disabled={disabled}
            onClick={() => {
              setEditing(false);
              onChange(key, {
                decided: out ? 'in' : 'out',
                ...(!line && { text: row.source, card: undefined, single: undefined }),
              });
            }}
            aria-label={`${t(out ? 'bringBack' : 'leaveOut')}: ${label}`}
            className={quiet}
          >
            {t(out ? 'bringBack' : 'leaveOut')}
          </button>
        )}
      </div>
      {single && !out && line && line.parts.length > 1 && (
        <p className="text-sm text-gray-600">{t('oneItem')}</p>
      )}
    </li>
  );
}

/** One product of a row: its words and its note, as the import will use them. */
function PartText({ part, name, card }: { part: ImportPart; name: string; card?: ProductCard }) {
  const locale = useLocale();
  const t = useTranslations('lists.importModal');
  const note = rowNote(part, card);
  const animal = part.cut?.animal[locale];
  return (
    <div className="wrap-break-word text-gray-900">
      <p>
        <span className="font-semibold">{name}</span>
        {note && <span className="text-gray-700"> — {note}</span>}
      </p>
      {animal && !card && (
        <p className="text-sm text-gray-600">
          {t('cutFallback', { animal, note: noteFor(part, [animal]) ?? '' })}
        </p>
      )}
    </div>
  );
}
