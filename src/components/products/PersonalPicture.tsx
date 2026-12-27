'use client';

import { Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { useEffect, useId, useRef, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { ModalBody, ModalFooter } from '@/components/ui/Modal';
import { ProductImage } from '@/components/ui/ProductImage';
import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';
import { localizedName } from '@/lib/catalog-name';
import { cardId, type NamedCard, type ProductCard } from '@/lib/product-card';
import { cn } from '@/lib/utils';
import {
  isBlank,
  repeatsPress,
  usePersonalPicture,
  variantOf,
  type SavedProduct,
} from '@/store/personalPicture';
import { ProductCardList } from './ProductCardList';
import { isUsedUp, usePictureProblemText } from './usePictureProblemText';

const GOOGLE_TERMS_URL = 'https://ai.google.dev/gemini-api/terms';

// The sides are in pixels: with 200 % text on a narrow phone a word of a button stays whole.
const primaryButton =
  'flex min-h-11 w-full items-center justify-center gap-[8px] rounded-xl bg-primary px-[12px] py-3 font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50';
const secondaryButton =
  'flex min-h-11 w-full items-center justify-center gap-[8px] rounded-xl px-[12px] py-2 font-semibold text-primary transition-colors hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50';
const textField =
  'w-full rounded-lg border-2 border-gray-300 px-4 py-3 text-gray-900 focus:border-blue-500 focus:outline-none read-only:bg-gray-100';
const errorText = 'text-sm text-red-700';

const keptUntil = (locale: string, expiresAt: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(expiresAt)
  );

/** The way into the pictures from the window of a new item; nothing while there is nothing to offer. */
export function PersonalPictureEntry({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations('catalog.personalPicture');
  const info = usePersonalPicture((state) => state.info);
  const failed = usePersonalPicture((state) => state.infoFailed && state.offered);
  const press = usePersonalPicture((state) => state.press);
  const load = usePersonalPicture((state) => state.load);
  const drawing = !!press && press.phase !== 'unconfirmed';
  // With a lost answer it is not known that anything is being drawn.
  const running = drawing && (press.phase === 'sending' || press.why === 'running');
  const draft = info?.draft ?? null;

  if (failed && !draft && !press) {
    return (
      <div className="mb-4 text-sm text-gray-700">
        <p role="status">{t('loadFailed')}</p>
        <button type="button" onClick={() => void load()} className={secondaryButton}>
          {t('retry')}
        </button>
      </div>
    );
  }
  if (!press && !draft && !info?.enabled) return null;

  return (
    <button
      type="button"
      onClick={onOpen}
      data-personal-entry=""
      className="mb-4 flex min-h-14 w-full items-center gap-[12px] rounded-xl border-2 border-primary/30 bg-primary/5 px-[12px] py-2 text-left font-semibold text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
    >
      {draft && !drawing ? (
        <ProductImage src={draft.imageUrl} alt="" size={40} className="size-[40px] shrink-0" />
      ) : drawing ? (
        <Loader2 className="size-[24px] shrink-0 animate-spin" aria-hidden="true" />
      ) : (
        <Sparkles className="size-[24px] shrink-0" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 wrap-anywhere">
        {running
          ? t('entryRunning')
          : draft && !drawing
            ? t('entryDraft')
            : press
              ? t('title')
              : t('entry')}
      </span>
    </button>
  );
}

/** The own product whose picture is drawn, and what only its screen has (AGE-2090). */
export type ReplaceTarget = {
  productId: string;
  /** The present picture, when there is one to show beside the new one. */
  current: string | null;
  /** The picture is being put on the product: nothing else may be done. */
  busy: boolean;
  /** Where the words of the change of the product stand. */
  outcome: ReactNode;
  onPut: (token: string) => void;
};

type PanelProps = {
  categoryId: string;
  onBack: () => void;
  onDone: () => void;
  /** The new product is in the catalogue now. */
  onSaved: (product: SavedProduct) => void;
  /** Puts a card into the list, as the window of a new item does. */
  onPick: (card: NamedCard) => void;
  adding: boolean;
  /** What became of that: the words of the window, with a link to the list. */
  addStatus: string;
  addError: string;
  addedToList: string | null;
};

type ReplaceProps = Pick<PanelProps, 'categoryId' | 'onBack'> & { replace: ReplaceTarget };
type AnyPanelProps =
  | (PanelProps & { replace?: undefined })
  | (ReplaceProps & Partial<Omit<PanelProps, 'categoryId' | 'onBack'>>);

export function PersonalPicturePanel({
  categoryId,
  onBack,
  onDone,
  onSaved,
  onPick,
  adding = false,
  addStatus = '',
  addError = '',
  addedToList = null,
  replace,
}: AnyPanelProps) {
  const productId = replace?.productId;
  const putting = !!replace?.busy;
  const t = useTranslations('catalog.personalPicture');
  const tCatalog = useTranslations('catalog');
  const locale = useLocale();
  const ids = useId();
  const state = usePersonalPicture();
  const {
    info,
    form,
    press,
    preparing,
    editing,
    problem,
    saveProblem,
    saved,
    saving,
    typedName,
    arrived,
    outcomeUnknown,
  } = state;
  const usedUp = info?.usedUp ?? null;
  const problemText = usePictureProblemText(usedUp);

  const draft = info?.draft ?? null;
  const enabled = info?.enabled ?? false;
  const drawing = !!press && press.phase !== 'unconfirmed';
  const unconfirmed = press?.phase === 'unconfirmed';
  const locked = !!press || saving || putting;
  // A product that the window of a new item has saved is not the business of an own product.
  const view = saved && !replace ? 'saved' : draft && (!editing || !enabled) ? 'result' : 'form';
  const name = draft ? (typedName?.token === draft.token ? typedName.value : draft.name) : '';
  // One rule for the button, the Enter key and "save anyway". An unconfirmed press does not stand in
  // the way: saving the draft that is there makes no new picture.
  const canSave = !!draft && !!name.trim() && !saving && !drawing;
  const attempts = info?.attempts ?? null;
  const exhausted = !!usedUp || attempts?.left === 0;
  const complete = form.mode === 'text' ? !isBlank(form.name) : !!form.photo;
  // Said next to what would send again, only while something can be sent.
  const doubt = outcomeUnknown && !press && enabled && view !== 'saved';
  // A press from here would carry another product, or none: it gets its own id and is paid.
  const doubtElsewhere = !!state.retry && state.retry.productId !== productId;
  // «Another variant» draws the draft, which may be other data than the unknown press had.
  const anotherRepeats =
    doubt && repeatsPress(state.retry, variantOf(state, categoryId, productId));
  const canPut = !!draft && !putting && !drawing;

  const root = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const photoRef = useRef<HTMLImageElement>(null);
  const doubtRef = useRef<HTMLParagraphElement>(null);

  // A control that was pressed may be gone after the answer; the focus stays in the window.
  useEffect(() => {
    const dialog = root.current?.closest('[role="dialog"]');
    const focused = document.activeElement;
    if (!dialog || (focused && focused !== dialog && dialog.contains(focused))) return;
    heading.current?.focus({ preventScroll: true });
  }, [view, drawing, unconfirmed, saving]);

  // With large text the error or the chosen photo can be out of sight.
  useEffect(() => {
    if (problem || saveProblem) alertRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [problem, saveProblem]);
  useEffect(() => {
    if (doubt) doubtRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [doubt]);
  useEffect(() => {
    if (form.photo) photoRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [form.photo]);

  const save = async (rejected?: string[]) => {
    const product = await state.save(categoryId, rejected);
    if (product) onSaved?.(product);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (view === 'result') {
      if (replace) {
        if (canPut) replace.onPut(draft!.token);
      } else if (canSave) void save();
    } else if (view === 'form' && !press && !putting && enabled && !exhausted && complete) {
      void state.startPress(categoryId, productId);
    }
  };

  const progress = drawing
    ? press.phase === 'checking'
      ? t(press.why === 'running' ? 'stillRunning' : 'checking')
      : t('drawing')
    : '';
  const savedName = saved ? localizedName(saved, locale) : '';
  const announced = progress || (preparing ? t('preparing') : arrived && draft ? t('ready') : '');

  // A refused save can take the draft with it, so its reason is shown on the form too.
  const shown = saveProblem ?? problem;
  // The banner of a used up month says it already.
  // A refusal of a press for another product is no news here.
  const foreign =
    shown?.code === 'personal_product_gone' && (!replace || shown.productId !== productId);
  const alert = shown && !foreign && !(usedUp && isUsedUp(shown.code)) ? shown : null;
  const cards: ProductCard[] = alert?.cards ?? [];

  const notices = (
    <div ref={alertRef} className="space-y-3">
      {usedUp && enabled && (
        <p role="status" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
          {problemText({ code: usedUp.code })}
        </p>
      )}
      {unconfirmed && (
        <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
          {t(press.why === 'running' ? 'stillRunning' : 'unknownOutcome')}
        </p>
      )}
      {doubt && (
        <p
          ref={doubtRef}
          id={`${ids}doubt`}
          role="alert"
          className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900"
        >
          {t(doubtElsewhere ? 'lastUnknownElsewhere' : 'lastUnknown')}
        </p>
      )}
      {alert && (
        <p role="alert" className={errorText}>
          {problemText(alert)}
        </p>
      )}
      <ProductCardList
        cards={cards}
        label={tCatalog('shared.existingCards')}
        disabled={adding || saving}
        onPick={(card) => onPick?.(card)}
        // As on the buttons: what is around a name does not grow with the text.
        className="[&_button]:gap-[12px] [&_button]:px-[12px] [&_button>:first-child]:size-[40px]"
      />
      {view === 'result' && alert?.canReject && cards.length > 0 && (
        <button
          type="button"
          disabled={!canSave}
          onClick={() => void save(cards.map(cardId))}
          className={secondaryButton}
        >
          {t('saveAnyway')}
        </button>
      )}
      {addError && (
        <p role="alert" className={errorText}>
          {addError}
        </p>
      )}
      {addStatus && (
        <p role="status" className="rounded-lg bg-green-50 p-3 text-sm text-green-800">
          {addStatus}
          {addedToList && (
            <Link
              href={`/lists/${addedToList}`}
              className="flex min-h-11 w-fit items-center underline"
            >
              {tCatalog('search.openList')}
            </Link>
          )}
        </p>
      )}
    </div>
  );

  const waiting = drawing && (
    <div className="flex items-start gap-3 rounded-lg bg-primary/5 p-3 text-sm text-gray-800">
      <Loader2
        className="size-[20px] shrink-0 animate-spin text-primary motion-reduce:animate-none"
        aria-hidden="true"
      />
      <div className="min-w-0 wrap-anywhere">
        <p>{progress}</p>
        {/* Not after a lost answer: there may be no picture to wait for. */}
        {(press.phase === 'sending' || press.why === 'running') && (
          <p className="mt-1 text-gray-600">{t('drawingClose')}</p>
        )}
      </div>
    </div>
  );

  const attemptsLine = enabled && attempts && (
    <p className="text-sm text-gray-600">
      {t('attemptsLeft', { left: attempts.left, limit: attempts.limit })}
    </p>
  );

  const checkButton = (
    <button
      type="button"
      disabled={saving}
      onClick={() => void state.check()}
      className={primaryButton}
    >
      {t('check')}
    </button>
  );

  // Not for what is known to be running, and not when nothing new can be sent.
  const changeButton = unconfirmed && press.why === 'lost' && enabled && !exhausted && (
    <button
      type="button"
      disabled={saving}
      onClick={state.changeOrRetry}
      className={secondaryButton}
    >
      {t('changeOrRetry')}
    </button>
  );

  return (
    <form ref={root} onSubmit={submit} noValidate className="modal-form">
      {/* Under the title of the window of an own product, as close as its other views are. */}
      <ModalBody className={cn('space-y-4', replace && 'pt-2')}>
        <p role="status" className="sr-only">
          {announced}
        </p>
        {/* That window has its title already: nothing here takes room, the focus still comes. */}
        <div className={cn(replace && 'sr-only')}>
          <h3
            ref={heading}
            tabIndex={-1}
            className="text-center text-xl font-bold text-gray-900 outline-none"
          >
            {t('title')}
          </h3>
        </div>

        {view === 'saved' && saved && (
          <>
            <p role="status" className="rounded-lg bg-green-50 p-4 text-center text-green-800">
              {t('saved', { name: savedName })}
            </p>
            {notices}
          </>
        )}

        {view === 'result' && draft && replace && (
          <>
            <div className="flex flex-col items-center gap-3 rounded-2xl border border-slate-200 bg-white p-4">
              <div className="flex flex-wrap items-end justify-center gap-[12px]">
                <figure className="flex flex-col items-center gap-1">
                  <ProductImage
                    src={draft.imageUrl}
                    alt=""
                    size={160}
                    className={cn('size-[160px] max-w-full', drawing && 'opacity-40')}
                    placeholderLabel={t('resultAlt')}
                  />
                  <figcaption className="text-sm font-bold text-gray-900">
                    {t('newPicture')}
                  </figcaption>
                </figure>
                {replace.current !== null && (
                  <figure className="flex flex-col items-center gap-1">
                    <ProductImage
                      src={replace.current}
                      alt=""
                      size={96}
                      className="size-[96px]"
                      placeholderLabel={t('currentPicture')}
                    />
                    <figcaption className="text-sm text-gray-600">{t('currentPicture')}</figcaption>
                  </figure>
                )}
              </div>
              {draft.source === 'text' && draft.name && (
                <p className="text-center text-sm text-gray-700 wrap-anywhere">
                  {t('drawnFrom', { name: draft.name })}
                </p>
              )}
              <p className="text-center text-xs text-gray-500">
                {t('keptUntil', { date: keptUntil(locale, draft.expiresAt) })}
              </p>
            </div>
            {waiting}
            {notices}
            {replace.outcome}
            {enabled && (
              <div className="space-y-1 text-center">
                {attemptsLine}
                {!exhausted && !anotherRepeats && (
                  <p className="text-sm text-gray-600">{t('anotherCost')}</p>
                )}
              </div>
            )}
            {enabled && !locked && (
              <button
                type="button"
                onClick={() => state.setEditing(true)}
                className={secondaryButton}
              >
                {t('change')}
              </button>
            )}
          </>
        )}

        {view === 'result' && draft && !replace && (
          <>
            <div className="flex flex-col items-center gap-3 rounded-2xl border border-slate-200 bg-white p-4">
              <ProductImage
                src={draft.imageUrl}
                alt={name ? name : t('resultAlt')}
                size={160}
                className={cn('size-[160px] max-w-full', drawing && 'opacity-40')}
                placeholderLabel={name || t('resultAlt')}
              />
              <div className="w-full">
                <label
                  htmlFor={`${ids}result`}
                  className="mb-1 block text-center text-sm font-medium text-gray-700"
                >
                  {t('resultNameLabel')}
                </label>
                {/* A textarea, so that a long name is seen whole. */}
                <textarea
                  id={`${ids}result`}
                  value={name}
                  rows={2}
                  maxLength={AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH}
                  readOnly={saving || drawing}
                  aria-describedby={name.trim() ? undefined : `${ids}needed`}
                  onChange={(event) => state.setTypedName(event.target.value.replace(/\n/g, ' '))}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }}
                  className={cn(
                    textField,
                    'field-sizing-content resize-none text-center font-bold'
                  )}
                />
                {!name.trim() && (
                  <p id={`${ids}needed`} className="mt-1 text-center text-sm text-gray-600">
                    {t('nameNeeded')}
                  </p>
                )}
              </div>
              <p className="text-center text-xs text-gray-500">
                {t('keptUntil', { date: keptUntil(locale, draft.expiresAt) })}
              </p>
            </div>
            {waiting}
            {notices}
            {enabled && (
              <div className="space-y-1 text-center">
                {attemptsLine}
                {/* Where it repeats the unknown press, the warning speaks of the cost instead. */}
                {!exhausted && !anotherRepeats && (
                  <p className="text-sm text-gray-600">{t('anotherCost')}</p>
                )}
              </div>
            )}
            {enabled && !locked && (
              <button
                type="button"
                onClick={() => state.setEditing(true)}
                className={secondaryButton}
              >
                {t('change')}
              </button>
            )}
          </>
        )}

        {view === 'form' && (
          <>
            {enabled && (
              <div
                role="group"
                aria-label={t('modeLabel')}
                className="flex flex-wrap rounded-xl border border-slate-200 bg-white p-1"
              >
                {(['text', 'photo'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={form.mode === mode}
                    disabled={locked}
                    onClick={() => state.setMode(mode)}
                    className={cn(
                      'flex min-h-11 flex-[1_1_7rem] items-center justify-center rounded-lg px-2 text-center font-semibold leading-tight focus-visible:outline-2 focus-visible:outline-primary',
                      form.mode === mode ? 'bg-primary/10 text-primary' : 'text-slate-600'
                    )}
                  >
                    {t(mode === 'text' ? 'byName' : 'byPhoto')}
                  </button>
                ))}
              </div>
            )}

            {enabled && form.mode === 'text' && (
              <div>
                <label
                  htmlFor={`${ids}name`}
                  className="mb-2 block text-sm font-medium text-gray-700"
                >
                  {t('nameLabel')}
                </label>
                <input
                  ref={nameInput}
                  id={`${ids}name`}
                  type="text"
                  value={form.name}
                  maxLength={AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH}
                  readOnly={locked}
                  autoComplete="off"
                  onChange={(event) => state.setName(event.target.value)}
                  className={textField}
                />
              </div>
            )}

            {enabled && form.mode === 'photo' && (
              <div className="space-y-3">
                {form.photo && (
                  // A picture of this device only, which the optimizer cannot read.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    ref={photoRef}
                    src={form.photo.url}
                    alt={t('photoAlt')}
                    className="mx-auto max-h-48 max-w-full rounded-lg object-contain"
                  />
                )}
                <button
                  type="button"
                  disabled={locked}
                  aria-busy={preparing}
                  onClick={() => fileInput.current?.click()}
                  className={cn(secondaryButton, 'border-2 border-primary/30')}
                >
                  {t(preparing ? 'preparing' : form.photo ? 'changePhoto' : 'choosePhoto')}
                </button>
                <input
                  ref={fileInput}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  hidden
                  data-testid="personal-photo-file"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    // The same file can be chosen again after an error.
                    event.target.value = '';
                    if (file) void state.choosePhoto(file);
                  }}
                />
                <div>
                  <label
                    htmlFor={`${ids}hint`}
                    className="mb-2 block text-sm font-medium text-gray-700"
                  >
                    {t('hintLabel')}
                  </label>
                  <input
                    id={`${ids}hint`}
                    type="text"
                    value={form.hint}
                    maxLength={AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH}
                    placeholder={t('hintPlaceholder')}
                    readOnly={locked}
                    autoComplete="off"
                    onChange={(event) => state.setHint(event.target.value)}
                    className={textField}
                  />
                </div>
                <div>
                  <p className="text-sm text-gray-600">{t('photoNote')}</p>
                  {/* On its own line, so that a finger can hit it. */}
                  <a
                    href={GOOGLE_TERMS_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="flex min-h-11 w-fit items-center text-sm text-gray-600 underline"
                  >
                    {t('photoTerms')}
                  </a>
                </div>
              </div>
            )}

            {waiting}
            {notices}
            {replace?.outcome}
            {attemptsLine}
            {draft && (
              <button
                type="button"
                onClick={() => state.setEditing(false)}
                className={secondaryButton}
              >
                {t('entryDraft')}
              </button>
            )}
          </>
        )}

        {view !== 'saved' && (
          <button type="button" disabled={putting} onClick={onBack} className={secondaryButton}>
            {t('back')}
          </button>
        )}
      </ModalBody>

      <ModalFooter className="space-y-2">
        {view === 'saved' && saved && (
          <>
            {!addedToList && (
              <button
                type="button"
                disabled={adding}
                onClick={() =>
                  onPick?.({ ...saved, nameEn: saved.nameEn ?? null, matchedVariant: null })
                }
                className={primaryButton}
              >
                {t('addToList')}
              </button>
            )}
            <button type="button" onClick={onDone} className={secondaryButton}>
              {t('done')}
            </button>
          </>
        )}
        {view === 'result' && (
          <>
            {unconfirmed && checkButton}
            {replace ? (
              <button
                type="submit"
                data-put-picture=""
                // Not `disabled` while it is sent: it keeps the focus in the window.
                disabled={!draft || drawing}
                aria-disabled={putting}
                className={primaryButton}
              >
                {putting && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                <span>{t(putting ? 'putting' : 'put')}</span>
              </button>
            ) : (
              <button type="submit" disabled={!canSave} className={primaryButton}>
                {saving && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                <span>{t(saving ? 'saving' : 'save')}</span>
              </button>
            )}
            {changeButton}
            {enabled && !unconfirmed && (
              <button
                type="button"
                disabled={locked || exhausted}
                aria-describedby={doubt ? `${ids}doubt` : undefined}
                onClick={() => void state.another(categoryId, productId)}
                className={secondaryButton}
              >
                <RefreshCw className="size-4 shrink-0" aria-hidden="true" />
                <span>{t('another')}</span>
              </button>
            )}
          </>
        )}
        {view === 'form' &&
          (unconfirmed ? (
            <>
              {checkButton}
              {changeButton}
            </>
          ) : (
            enabled && (
              <button
                type="submit"
                aria-describedby={doubt ? `${ids}doubt` : undefined}
                disabled={locked || preparing || exhausted || !complete}
                className={primaryButton}
              >
                {t('create')}
              </button>
            )
          ))}
      </ModalFooter>
    </form>
  );
}
