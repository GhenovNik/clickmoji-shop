'use client';

import { ListChecks, Loader2, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ImportRequestError, useImportListText } from '@/hooks/useListMutations';
import { ImportSearchContext, type ImportPlace } from '@/hooks/import-place';
import { usePictureText } from '@/hooks/usePictureText';
import type { Locale } from '@/i18n/config';
import { cn } from '@/lib/utils';
import { PendingEmojiActions } from '@/components/products/PendingEmojiActions';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';
import {
  chosenLine,
  isAdditionTooLong,
  isBareDetail,
  MAX_IMPORT_TEXT_CHARS,
  MAX_NOTE_ADDITION_CHARS,
  MAX_REVIEW_TEXT_CHARS,
  parseImportLine,
  parseImportText,
} from '@/lib/import-lines';
import {
  newImportRequestId,
  type ImportedProduct,
  type ImportLineChoice,
} from '@/lib/import-request';
import {
  dividedLine,
  divideRow,
  previewRows,
  rowsToSend,
  showRows,
  type LinePart,
  type PreviewRow,
  type ShownRow,
} from '@/lib/import-rows';
import { MAX_FILE_BYTES, MAX_PICTURE_PIXELS } from '@/lib/picture-text';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { cardId, type ProductCard } from '@/lib/product-card';
import { ImportLineIssue, type OpenLine } from './ImportLineIssue';
import { ImportPreview } from './ImportPreview';
import { PictureTextControls } from './PictureTextControls';

interface ImportListModalProps {
  listId: string;
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  /** A list that is not a personal one; the window belongs to it for as long as it is mounted. */
  place?: ImportPlace;
}

type Report = {
  added: ImportedProduct[];
  created: Array<ImportedProduct & { offer?: PendingEmojiOffer }>;
  lines: OpenLine[];
};
/** A line to send: `key` is the open line it answers, absent for a row of the preview. */
type Outgoing = { key?: number; text: string; choice?: Omit<ImportLineChoice, 'line'> };

const primaryButton =
  'flex flex-1 items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-purple-500 to-indigo-600 px-4 py-3 font-semibold text-white transition-all hover:from-purple-600 hover:to-indigo-700 disabled:cursor-not-allowed disabled:opacity-50';

const cancelButton =
  'flex-1 rounded-lg border-2 border-gray-300 px-4 py-3 font-semibold text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-50';

const keep = (line: OpenLine) => {
  // An answer of the version before `addition` has it in the note.
  const note = line.addition ?? line.note;
  return {
    ...(line.of && { part: line.of.part }),
    ...(line.single && { single: true as const }),
    ...(line.divided && { divided: true as const }),
    ...(note && { note }),
  };
};
/** The text that goes to the server for a line: with a product of a line goes all of it. */
const sentText = ({ text, of }: { text: string; of?: LinePart }) => of?.text ?? text;
const asLine = (key: number, line: { text: string; of?: LinePart }): Outgoing => ({
  key,
  text: sentText(line),
  ...(line.of && { choice: { part: line.of.part } }),
});

/** The press "none of these cards": the name and everything that was shown for it. */
const confirmation = (line: OpenLine): Outgoing => ({
  key: line.key,
  text: sentText(line),
  choice: {
    ...keep(line),
    ...(line.draft && { draft: line.draft }),
    confirmation: {
      name: line.name,
      rejected: [...new Set([...line.rejected, ...line.cards.map(cardId)])],
      ...(line.draft && { draft: line.draft }),
    },
  },
});

const picked = (line: OpenLine, card: ProductCard): Outgoing => ({
  key: line.key,
  text: sentText(line),
  choice: {
    ...keep(line),
    pick: { productId: card.id, variantId: card.matchedVariant?.id ?? null },
  },
});

/**
 * The content of a step; the same content is the same step, whoever sends it again. A line goes once
 * for all its products, however long it is.
 */
const stepOf = (outgoing: Outgoing[]) => {
  const lines: string[] = [];
  const choices: ImportLineChoice[] = [];
  let before: number | undefined;
  for (const { text, choice } of outgoing) {
    const part = choice?.part;
    const same = before !== undefined && part !== undefined && part > before;
    if (!same || text !== lines.at(-1)) lines.push(text);
    if (choice) choices.push({ line: lines.length - 1, ...choice });
    before = part;
  }
  return { text: lines.join('\n'), ...(choices.length > 0 && { choices }) };
};

const isOneLine = ({ text }: Outgoing) => parseImportText(text).length === 1;

export default function ImportListModal({
  listId,
  isOpen,
  onClose,
  onSuccess,
  place,
}: ImportListModalProps) {
  const [text, setText] = useState('');
  // Null while the person is at the text; `former` keeps what was done with its lines till then.
  const [rows, setRows] = useState<PreviewRow[] | null>(null);
  const [former, setFormer] = useState<PreviewRow[]>([]);
  const [onlyIngredients, setOnlyIngredients] = useState(false);
  const [error, setError] = useState('');
  // The request whose answer was lost, so nobody knows whether it was carried out.
  const [lostRequest, setLostRequest] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const pending = useRef(false);
  const nextKey = useRef(0);
  // The ids of steps that may have been written without an answer about it: the same step goes out
  // again under the same id, so it cannot add its lines twice.
  const requestIds = useRef(new Map<string, { id: string; lost?: true }>());
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heading = useRef<HTMLParagraphElement>(null);
  const importMutation = useImportListText(place);
  const isImporting = importMutation.isPending;
  const t = useTranslations('lists');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const [chosenLanguage, setChosenLanguage] = useState<Locale | null>(null);
  const pictureLanguage = chosenLanguage ?? locale;
  const picture = usePictureText({
    listId,
    isOpen,
    // Typing goes on during the reading, so the text is added to what the field holds by then.
    onText: (found) =>
      setText((typed) => [typed.trimEnd(), found].filter((part) => part !== '').join('\n')),
    onFailure: (reason) =>
      setError(
        t(`importModal.pictureFailed.${reason}`, {
          megabytes: MAX_FILE_BYTES / 1024 / 1024,
          megapixels: MAX_PICTURE_PIXELS / 1_000_000,
        })
      ),
  });
  // Nothing is sent or added while a picture is read; only closing the window is free then.
  const busy = isImporting || picture.state === 'reading';

  const previewing = rows !== null;
  useEffect(() => {
    if (previewing) heading.current?.focus({ preventScroll: true });
  }, [previewing]);

  useEffect(
    () => () => {
      if (closeTimer.current) clearTimeout(closeTimer.current);
    },
    [isOpen, listId]
  );

  if (!isOpen) return null;

  const handleClose = () => {
    if (pending.current) return;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    picture.cancel();
    requestIds.current.clear();
    setText('');
    setRows(null);
    setFormer([]);
    setOnlyIngredients(false);
    setError('');
    setLostRequest(null);
    setReport(null);
    onClose();
  };

  const show = (next: Report) => {
    setReport(next);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    // The result stays visible briefly; a line without a decision or an offer to make a picture
    // keeps the window open.
    if (next.lines.length === 0 && next.created.length === 0) {
      closeTimer.current = setTimeout(handleClose, 3000);
    }
  };

  const send = async (body: ReturnType<typeof stepOf>) => {
    const key = JSON.stringify([listId, body]);
    const known = requestIds.current.get(key) ?? { id: newImportRequestId() };
    const requestId = known.id;
    requestIds.current.set(key, known);
    setError('');
    setLostRequest(null);
    try {
      const { results } = await importMutation.mutateAsync({ listId, requestId, ...body });
      requestIds.current.delete(key);
      return results;
    } catch (error) {
      setError(error instanceof Error ? error.message : t('importMutation.failed'));
      const { answered, status, code } =
        error instanceof ImportRequestError ? error : { answered: true };
      if (!answered) setLostRequest(JSON.stringify(body));
      // A refusal ends a step, but says nothing about an earlier copy whose answer was lost; 500
      // does not say whether the step was written. 409 means that this id is of no use any more.
      if (!answered || status === 500 || code === 'IMPORT_AI_UNKNOWN') known.lost = true;
      // Only a recorded failure, not an in-flight claim, ends a lost AI-only step.
      if (!known.lost || status === 409 || code === 'IMPORT_AI_FAILED') {
        requestIds.current.delete(key);
      }
      return null;
    }
  };

  const readPicture = (file: File) => {
    if (pending.current || picture.state === 'reading') return;
    setError('');
    void picture.read(file, pictureLanguage);
  };

  /** Sends lines and puts what the server answered in their place. */
  const submit = async (outgoing: Outgoing[]) => {
    if (pending.current) return;
    pending.current = true;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    try {
      const lines = outgoing.filter(isOneLine);
      if (
        lines.some(({ text, choice }) =>
          isAdditionTooLong(chosenLine(parseImportLine(text), choice), choice?.note)
        )
      ) {
        setError(t('importModal.noteTooLong', { max: MAX_NOTE_ADDITION_CHARS }));
        return;
      }
      const results = await send(stepOf(lines));
      if (!results) return;

      const before = report ?? { added: [], created: [], lines: [] };
      const answers = results.unresolved.map((issue) => {
        const { key, text, choice } = lines[issue.line] ?? {};
        const of = text && choice?.part !== undefined && { text, part: choice.part };
        return { issue: { ...issue, key: nextKey.current++, ...(of && { of }) }, replaces: key };
      });
      const sent = new Set(lines.map(({ key }) => key));
      // The server lists a created product among the added ones too; show it once.
      const created = new Set(results.created.map(({ id }) => id));
      setText('');
      setRows(null);
      setFormer([]);
      show({
        added: [...before.added, ...results.added.filter(({ id }) => !created.delete(id))],
        created: [
          ...before.created,
          ...results.created.map((product) => ({ ...product, offer: results.emojiOffer })),
        ],
        lines: [
          ...before.lines.flatMap((line) =>
            sent.has(line.key)
              ? answers.filter(({ replaces }) => replaces === line.key).map(({ issue }) => issue)
              : [line]
          ),
          ...answers.filter(({ replaces }) => replaces === undefined).map(({ issue }) => issue),
        ],
      });
      heading.current?.focus({ preventScroll: true });
      try {
        void Promise.resolve(onSuccess?.()).catch((error: unknown) =>
          console.error('Error refreshing imported list:', error)
        );
      } catch (error) {
        console.error('Error refreshing imported list:', error);
      }
    } finally {
      pending.current = false;
    }
  };

  const shown = showRows(rows ?? [], onlyIngredients);
  const toSend: Outgoing[] = rowsToSend(shown);
  const changeRows = (change: (current: PreviewRow[]) => PreviewRow[]) => {
    setError('');
    setRows((current) => current && change(current));
  };
  const newKey = () => nextKey.current++;

  /** From the text to its rows. Nothing is sent here. */
  const handleReview = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (text.length > MAX_REVIEW_TEXT_CHARS) {
      setError(t('importModal.textTooLong', { max: MAX_REVIEW_TEXT_CHARS }));
      return;
    }
    const next = previewRows(text, former, newKey);
    const found = next.some(({ source }) => !isBareDetail(source));
    setError(found ? '' : t(text.trim() ? 'importModal.noLines' : 'importModal.emptyText'));
    if (found) setRows(next);
  };
  const handleBack = () => {
    setFormer(rows ?? []);
    setRows(null);
    setError('');
  };
  const handleDivide = (row: ShownRow, taken?: { part: number; card: ProductCard }) => {
    const divided = divideRow(row, newKey, taken);
    changeRows((current) => current.flatMap((one) => (one.key === row.key ? divided : [one])));
    heading.current?.focus({ preventScroll: true });
  };
  /** The confirmation: the first request of an import, and the first that can write anything. */
  const handleImport = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || toSend.length === 0) return;
    if (stepOf(toSend).text.length > MAX_IMPORT_TEXT_CHARS) {
      setError(t('importModal.rowsTooLong', { max: MAX_IMPORT_TEXT_CHARS }));
      return;
    }
    void submit(toSend);
  };

  const lines = report?.lines ?? [];
  const setLines = (next: OpenLine[]) => report && show({ ...report, lines: next });
  const handleConfirm = (line: OpenLine) => {
    if (line.draft) {
      void submit([confirmation(line)]);
      return;
    }
    // A rejection without a draft needs the AI. All such lines share one call, so it starts when
    // the last of them is decided, or on the button below.
    const next = lines.map((one) =>
      one.key === line.key ? { ...one, marked: true as const } : one
    );
    setLines(next);
    const undecided = next.some(
      ({ kind, draft, marked }) => kind === 'similar' && !draft && !marked
    );
    if (!undecided) void submit(next.filter(({ marked }) => marked).map(confirmation));
  };

  const drafts = lines.filter(({ kind }) => kind === 'new');
  const suggested = lines.filter(
    ({ kind, cards, marked }) =>
      !marked && (kind === 'exact' || kind === 'similar') && cards.length === 1
  );
  const unparsed = lines.filter(({ kind }) => kind === 'unavailable' || kind === 'unknown');
  const marked = lines.filter((line) => line.marked);
  // A repeat keeps the cards rejected before; without them it is a plain line again.
  const again = [...marked, ...unparsed].map((line) =>
    line.marked || line.rejected.length > 0
      ? confirmation(line)
      : { key: line.key, text: sentText(line), choice: keep(line) }
  );
  const isLost =
    lostRequest !== null && (!!report || lostRequest === JSON.stringify(stepOf(toSend)));

  // Keep the personal footer's equal halves while they fit. With large text both
  // windows use a row per action, leaving room for the input above them.
  const form = cn('modal-form', !place && '@min-[18rem]:overflow-hidden');
  const footer = cn(
    'flex gap-3 @max-[18rem]:flex-wrap @max-[18rem]:[&>button]:basis-auto @max-[18rem]:[&>button]:p-1 @max-[18rem]:[&>button]:flex-wrap @max-[18rem]:[&>button]:gap-1',
    place
      ? 'flex-wrap [&>button]:basis-auto'
      : '@min-[18rem]:sticky @min-[18rem]:wrap-normal @min-[18rem]:[&>button]:min-w-auto'
  );
  const targetNote = place && <p className="text-sm text-gray-700 wrap-anywhere">{place.target}</p>;

  return (
    <Modal
      label={t('importModal.title')}
      onClose={handleClose}
      closeDisabled={isImporting}
      className="@container max-w-2xl modal-panel-large-text"
    >
      <div className="modal-header flex justify-between items-center">
        <h2 className="text-2xl @max-[18rem]:text-base font-bold text-gray-900">
          {t('importModal.title')}
        </h2>
        <button
          onClick={handleClose}
          disabled={isImporting}
          aria-label={tCommon('close')}
          // The area of a finger; the margins give back the room, so the sign and the header stay.
          className="-my-1.5 -mr-[15px] flex h-11 w-11 @max-[18rem]:w-[44px] shrink-0 items-center justify-center text-gray-400 hover:text-gray-600 text-2xl leading-none"
        >
          ×
        </button>
      </div>

      {!report && rows ? (
        <form key="preview" onSubmit={handleImport} className={form}>
          <ModalBody className="space-y-3 @max-[18rem]:min-h-[160px]">
            {error && (
              <p role="alert" className="text-red-600 text-sm">
                {error}
              </p>
            )}
            {isLost && (
              <p role="status" className="text-sm text-amber-800">
                {t('importModal.outcomeUnknown')}
              </p>
            )}
            {targetNote}
            <ImportSearchContext value={place?.search ?? null}>
              <ImportPreview
                rows={shown}
                selected={toSend.length}
                onlyIngredients={onlyIngredients}
                disabled={busy}
                heading={heading}
                onOnlyIngredients={(on) => {
                  setError('');
                  setOnlyIngredients(on);
                }}
                onBack={handleBack}
                onChange={(key, change) =>
                  changeRows((current) =>
                    current.map((row) =>
                      row.key === key ? { ...row, unsure: undefined, ...change } : row
                    )
                  )
                }
                onDivide={handleDivide}
              />
            </ImportSearchContext>
          </ModalBody>
          <ModalFooter className={footer}>
            <button
              type="button"
              onClick={handleClose}
              disabled={isImporting}
              className={cancelButton}
            >
              {t('importModal.cancel')}
            </button>
            <button type="submit" disabled={busy || toSend.length === 0} className={primaryButton}>
              {isImporting ? (
                <>
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  <span>{t('importModal.importing')}</span>
                </>
              ) : (
                <>
                  <Sparkles className="size-4" aria-hidden="true" />
                  <span>{t(isLost ? 'importModal.parseAgain' : 'importModal.import')}</span>
                </>
              )}
            </button>
          </ModalFooter>
        </form>
      ) : !report ? (
        <form key="text" onSubmit={handleReview} className={form}>
          <ModalBody className="@max-[18rem]:min-h-[160px]">
            <div className="mb-4">
              <label htmlFor="listText" className="block text-sm font-medium text-gray-700 mb-2">
                {t('importModal.textLabel')}
              </label>
              <textarea
                id="listText"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onPaste={(e) => {
                  // Office apps put a picture of the copied text beside it; the text is better.
                  const [file] = e.clipboardData.files;
                  if (!file || e.clipboardData.getData('text/plain')) return;
                  e.preventDefault();
                  readPicture(file);
                }}
                placeholder={t('importModal.textPlaceholder')}
                className="w-full px-4 py-3 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-gray-900 font-mono text-sm"
                rows={6}
                autoFocus
              />
              <PictureTextControls
                state={picture.state}
                language={pictureLanguage}
                disabled={isImporting}
                onLanguage={setChosenLanguage}
                onFile={readPicture}
                onCancel={picture.cancel}
                wraps
              />
              {error && (
                <p role="alert" className="text-red-500 text-sm mt-2">
                  {error}
                </p>
              )}
            </div>

            <div className="bg-gradient-to-r from-purple-50 to-indigo-50 rounded-lg p-4 mb-4">
              <p className="text-sm text-gray-700 font-semibold mb-2 flex items-center gap-2">
                <Sparkles className="size-4 shrink-0" aria-hidden="true" />
                <span>{t('importModal.aiTitle')}</span>
              </p>
              <ul className="text-sm text-gray-600 space-y-1 ml-6">
                <li>• {t('importModal.aiRecognize')}</li>
                <li>• {t('importModal.aiCategories')}</li>
                <li>• {t('importModal.aiQuantities')}</li>
                <li>• {t('importModal.aiCreate')}</li>
              </ul>
            </div>
          </ModalBody>
          <ModalFooter className={footer}>
            <button type="button" onClick={handleClose} className={cancelButton}>
              {t('importModal.cancel')}
            </button>
            <button type="submit" disabled={busy || !text.trim()} className={primaryButton}>
              <ListChecks className="size-4" aria-hidden="true" />
              <span>{t('importModal.review')}</span>
            </button>
          </ModalFooter>
        </form>
      ) : (
        <>
          <ModalBody className="space-y-4">
            <div className="bg-green-50 border border-green-200 rounded-lg p-4">
              <p
                ref={heading}
                tabIndex={-1}
                role="status"
                className="text-green-800 font-semibold mb-2 focus:outline-none"
              >
                {t(
                  lines.length === 0
                    ? 'importModal.doneTitle'
                    : report.added.length || report.created.length
                      ? 'importModal.partialTitle'
                      : 'importModal.choiceTitle'
                )}
              </p>
              <div className="text-sm text-green-700 space-y-1">
                <p>
                  • {t('importModal.addedLabel')}{' '}
                  <strong>{report.added.length + report.created.length}</strong>
                </p>
                {report.added.map((item, index) => (
                  <p key={index} className="ml-4 wrap-break-word">
                    {item.name}
                    {item.note && ` - ${item.note}`}
                  </p>
                ))}
                <p>
                  • {t('importModal.createdLabel')} <strong>{report.created.length}</strong>
                </p>
              </div>
            </div>

            {error && (
              <p role="alert" className="text-red-600 text-sm">
                {error}
              </p>
            )}
            {isLost && (
              <p role="status" className="text-sm text-amber-800">
                {t('importModal.outcomeUnknown')}
              </p>
            )}
            {isImporting && (
              <p role="status" className="text-sm text-gray-700">
                {t('importModal.importing')}
              </p>
            )}

            {lines.length > 0 && (
              <section className="space-y-3">
                <h3 className="font-semibold text-gray-900">
                  {t('importModal.unresolvedTitle', { count: lines.length })}
                </h3>
                {targetNote}
                {place && drafts.length > 0 && (
                  <p className="text-sm text-gray-700">{place.catalogue}</p>
                )}
                <ul className="space-y-3">
                  {lines.map((line) => (
                    <ImportLineIssue
                      key={line.key}
                      line={line}
                      disabled={busy}
                      onPick={(one, card) => void submit([picked(one, card)])}
                      onConfirm={handleConfirm}
                      onSplit={(one) =>
                        void submit(
                          dividedLine(parseImportLine(one.text)).map((part) =>
                            asLine(one.key, part)
                          )
                        )
                      }
                      onSingle={(one) =>
                        void submit([
                          {
                            key: one.key,
                            text: one.text,
                            choice: { ...keep(one), single: true },
                          },
                        ])
                      }
                      onEdit={(one, edited) =>
                        void submit([
                          edited === one.text
                            ? asLine(one.key, one)
                            : { key: one.key, text: edited.replace(/\s+/g, ' ').trim() },
                        ])
                      }
                      onSkip={(one) => setLines(lines.filter(({ key }) => key !== one.key))}
                    />
                  ))}
                </ul>
              </section>
            )}

            {report.created.length > 0 && (
              <div className="bg-purple-50 border border-purple-200 rounded-lg p-4">
                <p className="font-semibold text-purple-900 mb-2">
                  {t('importModal.createdTitle')}
                </p>
                <p className="mb-3 text-sm text-purple-900">
                  {t('importModal.emojiQuestion', {
                    names: report.created.map(({ name }) => name).join(', '),
                  })}
                </p>
                <ul className="space-y-3 text-sm text-purple-700">
                  {report.created.map((item) => (
                    <li key={item.id} className="space-y-2">
                      <p className="wrap-break-word">
                        {item.name} ({item.category}){item.note && ` - ${item.note}`}
                      </p>
                      {item.offer && (
                        <PendingEmojiActions
                          offer={item.offer}
                          productId={item.id}
                          name={item.name}
                          place={place?.pictures}
                          onSaved={place?.onPictureSaved}
                        />
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </ModalBody>
          <ModalFooter className="flex flex-col gap-2">
            {suggested.length > 1 && (
              <button
                type="button"
                disabled={busy}
                className={primaryButton}
                onClick={() => void submit(suggested.map((line) => picked(line, line.cards[0])))}
              >
                {t('importModal.acceptAll', { count: suggested.length })}
              </button>
            )}
            {drafts.length > 1 && (
              <button
                type="button"
                disabled={busy}
                className={primaryButton}
                onClick={() => void submit(drafts.map(confirmation))}
              >
                {t('importModal.createAll', { count: drafts.length })}
              </button>
            )}
            {again.length > 0 && (
              <button
                type="button"
                disabled={busy}
                className={primaryButton}
                onClick={() => void submit(again)}
              >
                {unparsed.length > 0
                  ? t('importModal.parseAgain')
                  : t('importModal.parseMarked', { count: again.length })}
              </button>
            )}
            {lines.length === 0 && report.created.length === 0 ? (
              <p className="text-center text-gray-500 text-sm">
                {t('importModal.closingIn', { seconds: 3 })}
              </p>
            ) : (
              <button
                type="button"
                disabled={busy}
                className="min-h-11 text-blue-700 underline disabled:opacity-50"
                onClick={handleClose}
              >
                {lines.length === 0 ? t('importModal.emojiLater') : tCommon('close')}
              </button>
            )}
          </ModalFooter>
        </>
      )}
    </Modal>
  );
}
