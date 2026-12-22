'use client';

import { Sparkles, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { useAddCardToList } from '@/hooks/useAddCardToList';
import { ImportRequestError, useImportListText } from '@/hooks/useListMutations';
import { usePictureText } from '@/hooks/usePictureText';
import type { Locale } from '@/i18n/config';
import { PendingEmojiActions } from '@/components/products/PendingEmojiActions';
import Modal, { ModalBody, ModalFooter } from '@/components/ui/Modal';
import { importLineAt, parseImportText, withoutImportLine } from '@/lib/import-lines';
import {
  newImportRequestId,
  type ImportedProduct,
  type ImportLineChoice,
} from '@/lib/import-request';
import { MAX_FILE_BYTES, MAX_PICTURE_PIXELS } from '@/lib/picture-text';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { cardId, cardName, type ProductCard } from '@/lib/product-card';
import { ImportLineHints, type LinePlace } from './ImportLineHints';
import { ImportLineIssue, type OpenLine } from './ImportLineIssue';
import { PictureTextControls } from './PictureTextControls';

interface ImportListModalProps {
  listId: string;
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

type Report = {
  added: ImportedProduct[];
  created: Array<ImportedProduct & { offer?: PendingEmojiOffer }>;
  lines: OpenLine[];
};
/** A line to send: `key` is the open line it answers, absent for the pasted text. */
type Outgoing = { key?: number; text: string; choice?: Omit<ImportLineChoice, 'line'> };

const primaryButton =
  'flex flex-1 items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-purple-500 to-indigo-600 px-4 py-3 font-semibold text-white transition-all hover:from-purple-600 hover:to-indigo-700 disabled:cursor-not-allowed disabled:opacity-50';

const keep = (line: OpenLine) => ({
  ...(line.single && { single: true as const }),
  ...(line.note && { note: line.note }),
});

/** The press "none of these cards": the name and everything that was shown for it. */
const confirmation = (line: OpenLine): Outgoing => ({
  key: line.key,
  text: line.text,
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
  text: line.text,
  choice: {
    ...keep(line),
    pick: { productId: card.id, variantId: card.matchedVariant?.id ?? null },
  },
});

const isOneLine = ({ text }: Outgoing) => parseImportText(text).length === 1;

export default function ImportListModal({
  listId,
  isOpen,
  onClose,
  onSuccess,
}: ImportListModalProps) {
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [hinted, setHinted] = useState('');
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
  const field = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLParagraphElement>(null);
  const importMutation = useImportListText();
  const addCard = useAddCardToList();
  const isImporting = importMutation.isPending;
  const adding = isImporting || addCard.isPending;
  const t = useTranslations('lists');
  const tCatalog = useTranslations('catalog');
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
  const busy = adding || picture.state === 'reading';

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
    setCaret(0);
    setHinted('');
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

  const send = async (wholeText: string, choices: ImportLineChoice[]) => {
    const body = { text: wholeText, ...(choices.length > 0 && { choices }) };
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
      if (!answered) setLostRequest(wholeText);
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
    setHinted('');
    void picture.read(file, pictureLanguage);
  };

  /** Sends lines and puts what the server answered in their place. */
  const submit = async (outgoing: Outgoing[] | string) => {
    if (pending.current) return;
    pending.current = true;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    try {
      const lines = typeof outgoing === 'string' ? [] : outgoing.filter(isOneLine);
      const results = await send(
        typeof outgoing === 'string' ? outgoing : lines.map((line) => line.text).join('\n'),
        lines.flatMap(({ choice }, line) => (choice ? [{ line, ...choice }] : []))
      );
      if (!results) return;

      const before = report ?? { added: [], created: [], lines: [] };
      const answers = results.unresolved.map((issue) => ({
        issue: { ...issue, key: nextKey.current++ },
        replaces: lines[issue.line]?.key,
      }));
      const sent = new Set(lines.map(({ key }) => key));
      // The server lists a created product among the added ones too; show it once.
      const created = new Set(results.created.map(({ id }) => id));
      setText('');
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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (text.trim()) void submit(text.trim());
    else setError(t('importModal.emptyText'));
  };

  const handleHint = async (card: ProductCard, place: LinePlace, part?: number) => {
    if (pending.current) return;
    pending.current = true;
    setError('');
    setHinted('');
    const { note } = part === undefined ? place.line : place.line.parts[part];
    try {
      await addCard.mutateAsync({ listId, card, note });
      const rest = withoutImportLine(text, place, part);
      setText(rest);
      setCaret(Math.min(place.start, rest.length));
      const name = cardName(card, locale);
      setHinted(t('importModal.hintAdded', { name: note ? `${name} (${note})` : name }));
      field.current?.focus({ preventScroll: true });
    } catch (error) {
      console.error('Error adding a card:', error);
      setError(tCatalog('shared.addProductFailed'));
    } finally {
      pending.current = false;
    }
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
      : { key: line.key, text: line.text, choice: keep(line) }
  );
  const isLost = lostRequest !== null && (!!report || lostRequest === text.trim());

  return (
    <Modal
      label={t('importModal.title')}
      onClose={handleClose}
      closeDisabled={adding}
      className="max-w-2xl"
    >
      <div className="modal-header flex justify-between items-center">
        <h2 className="text-2xl font-bold text-gray-900">{t('importModal.title')}</h2>
        <button
          onClick={handleClose}
          disabled={adding}
          aria-label={tCommon('close')}
          className="text-gray-400 hover:text-gray-600 text-2xl leading-none"
        >
          ×
        </button>
      </div>

      {!report ? (
        <form onSubmit={handleSubmit} className="modal-form">
          <ModalBody>
            <div className="mb-4">
              <label htmlFor="listText" className="block text-sm font-medium text-gray-700 mb-2">
                {t('importModal.textLabel')}
              </label>
              <textarea
                ref={field}
                id="listText"
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setCaret(e.target.selectionStart);
                  setHinted('');
                }}
                onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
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
                disabled={isImporting}
                readOnly={addCard.isPending}
              />
              <PictureTextControls
                state={picture.state}
                language={pictureLanguage}
                disabled={adding}
                onLanguage={setChosenLanguage}
                onFile={readPicture}
                onCancel={picture.cancel}
              />
              {error && (
                <p role="alert" className="text-red-500 text-sm mt-2">
                  {error}
                </p>
              )}
              {isLost && (
                <p role="status" className="mt-2 text-sm text-amber-800">
                  {t('importModal.outcomeUnknown')}
                </p>
              )}
              {hinted && (
                <p role="status" className="mt-2 text-sm text-green-800">
                  {hinted}
                </p>
              )}
              <ImportLineHints
                place={importLineAt(text, caret)}
                disabled={busy}
                onPick={(card, place, part) => void handleHint(card, place, part)}
              />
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
          <ModalFooter className="flex gap-3">
            <button
              type="button"
              onClick={handleClose}
              disabled={adding}
              className="flex-1 px-4 py-3 border-2 border-gray-300 text-gray-700 rounded-lg font-semibold hover:bg-gray-50 transition-colors disabled:opacity-50"
            >
              {t('importModal.cancel')}
            </button>
            <button type="submit" disabled={busy || !text.trim()} className={primaryButton}>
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
                <ul className="space-y-3">
                  {lines.map((line) => (
                    <ImportLineIssue
                      key={line.key}
                      line={line}
                      disabled={busy}
                      onPick={(one, card) => void submit([picked(one, card)])}
                      onConfirm={handleConfirm}
                      onSplit={(one) =>
                        void submit((one.parts ?? []).map((part) => ({ key: one.key, text: part })))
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
                        void submit([{ key: one.key, text: edited.replace(/\s+/g, ' ').trim() }])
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
