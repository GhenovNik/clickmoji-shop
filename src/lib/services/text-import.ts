import type { PrismaClient } from '@prisma/client';
import { CATEGORY_ID_PATTERN } from '@/lib/ai-input-validation';
import { localizedName } from '@/lib/catalog-name';
import { parseImportLine, parseImportText, type ImportLine } from '@/lib/import-lines';
import type {
  ImportedProduct,
  ImportIssue,
  ImportLineChoice,
  ImportReport,
} from '@/lib/import-request';
import { lockOwnedList } from '@/lib/list-lock';
import type { CatalogLocale } from '@/lib/product-image';
import type { ProductCard } from '@/lib/product-card';
import { decide, mergeCards, type Decision, type ProductDraft } from '@/lib/product-choice';
import { mergeNotes } from '@/lib/product-name';
import type { ParsedShoppingListProduct } from '@/lib/services/ai-products';
import { importRecordId } from '@/lib/services/import-request-store';
import {
  createProductFromDraft,
  lockProductCreation,
  ProductCreationLimitError,
  readConfirmation,
  readDraft,
} from '@/lib/services/product-creation';
import { searchManyProducts, visibleProductCards } from '@/lib/services/product-search';

// The steps of the text import around the paid call (AGE-1979). The route handles HTTP, the request
// store and the AI; every rule about a line is `decide`.

const MAX_NOTE_LENGTH = 500;
const WRITE_TIMEOUT_MS = 30_000;

type Category = { id: string; name: string; nameEn: string };
export type ImportContext = {
  user: { id: string; role: string | null | undefined };
  listId: string;
  request: { userId: string; id: string; fingerprint: string };
  locale: CatalogLocale;
  categories: Category[];
};
export type LineTask = { index: number; line: ImportLine; choice?: ImportLineChoice };

export class ImportListGoneError extends Error {}

/** Choices are input: null when one is malformed or names a line that is not in the text. */
export function readLineChoices(value: unknown, lineCount: number): ImportLineChoice[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > lineCount) return null;
  const seen = new Set<number>();
  const choices: ImportLineChoice[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const raw = entry as Record<string, unknown>;
    const line = raw.line;
    if (typeof line !== 'number' || !Number.isInteger(line)) return null;
    if (line < 0 || line >= lineCount || seen.has(line)) return null;
    seen.add(line);

    const draft = readDraft(raw.draft);
    if (draft === null) return null;
    if (raw.note !== undefined && typeof raw.note !== 'string') return null;
    if (typeof raw.note === 'string' && raw.note.length > MAX_NOTE_LENGTH) return null;
    let pick: ImportLineChoice['pick'];
    if (raw.pick !== undefined) {
      const { productId, variantId = null } = (raw.pick ?? {}) as Record<string, unknown>;
      if (typeof productId !== 'string' || !CATEGORY_ID_PATTERN.test(productId)) return null;
      if (variantId !== null && typeof variantId !== 'string') return null;
      pick = { productId, variantId };
    }
    const confirmation = readConfirmation(raw.confirmation);
    choices.push({
      line,
      ...(raw.single === true && { single: true as const }),
      ...(pick && { pick }),
      ...(draft && { draft }),
      ...(confirmation && { confirmation }),
      ...(typeof raw.note === 'string' && raw.note.trim() && { note: raw.note.trim() }),
    });
  }
  return choices;
}

export function lineTasks(text: string, choices: ImportLineChoice[]): LineTask[] {
  const choiceOf = new Map(choices.map((choice) => [choice.line, choice]));
  return parseImportText(text).map((line, index) => ({ index, line, choice: choiceOf.get(index) }));
}

const noteOf = ({ line, choice }: LineTask) => choice?.note ?? line.note;

type Planned = LineTask & {
  decision: Decision;
  /** Set when the person took a card; it is visible to them and is written as it is. */
  picked?: ProductCard;
};

/**
 * Finds the cards of every line and decides what to do with it; writes nothing. Rule 1: any failed
 * search, of a line or of a part, rejects the whole call.
 */
export async function planLines(context: ImportContext, tasks: LineTask[]): Promise<Planned[]> {
  const { user, locale } = context;
  const search = (terms: string[]) => searchManyProducts({ terms, userId: user.id, locale });

  const picks = await visibleProductCards({
    ids: tasks.flatMap(({ choice }) => (choice?.pick ? [choice.pick.productId] : [])),
    userId: user.id,
  });
  const pickedCard = ({ choice }: LineTask): ProductCard | undefined => {
    if (!choice?.pick) return undefined;
    const product = picks.get(choice.pick.productId);
    if (!product || !choice.pick.variantId) return product;
    const variant = product.variants.find(({ id }) => id === choice.pick?.variantId);
    return variant && { ...product, matchedVariant: variant };
  };

  const terms = tasks.map(({ line, choice }) =>
    choice?.draft ? [line.name, choice.draft.nameRu, choice.draft.nameEn] : [line.name]
  );
  const found = await search(terms.flat());
  let offset = 0;
  const cardsOf = terms.map((names) => {
    const [cards, ...draftCards] = found.slice(offset, (offset += names.length));
    return { cards, draftCards: draftCards.flat() };
  });

  // The parts of a line are candidates only while the whole line has no exact card.
  const split = tasks.map(({ line, choice }, index) =>
    choice?.single || cardsOf[index].cards.some((card) => card.match === 'exact') ? [] : line.parts
  );
  const partsFound = await search(split.flat().map(({ name }) => name));
  offset = 0;
  return tasks.map((task, index) => {
    const parts = partsFound.slice(offset, (offset += split[index].length));
    const { draft, confirmation } = task.choice ?? {};
    const decision = decide({
      name: task.line.name,
      ...cardsOf[index],
      ...(parts.length > 0 && { parts }),
      draft,
      confirmation,
    });
    return { ...task, decision, picked: pickedCard(task) };
  });
}

function cardName(card: ProductCard, locale: CatalogLocale) {
  const product = localizedName(card, locale);
  return card.matchedVariant
    ? `${product} (${localizedName(card.matchedVariant, locale)})`
    : product;
}

function issue(
  task: LineTask,
  kind: ImportIssue['kind'],
  cards: ProductCard[] = [],
  extra: Partial<ImportIssue> = {}
): ImportIssue {
  const { line, choice } = task;
  const note = noteOf(task);
  return {
    line: task.index,
    text: line.text,
    name: line.name,
    ...(note && { note }),
    kind,
    cards,
    rejected: choice?.confirmation?.rejected ?? [],
    ...(choice?.single && { single: true as const }),
    ...extra,
  };
}

const draftView = (draft: ProductDraft, { categories, locale }: ImportContext) => {
  const category = categories.find(({ id }) => id === draft.categoryId);
  return { draft, ...(category && { category: localizedName(category, locale) }) };
};

/** What the person sees for a decision that neither adds nor needs the AI. */
function issueOf(task: LineTask, decision: Decision, context: ImportContext): ImportIssue {
  const draft = task.choice?.draft && draftView(task.choice.draft, context);
  if (decision.action === 'choose') return issue(task, decision.reason, decision.cards, draft);
  if (decision.action === 'split') {
    return issue(task, 'split', [], { parts: task.line.parts.map(({ text }) => text) });
  }
  return issue(task, 'new', [], draft);
}

const REPORT_SELECT = {
  id: true,
  note: true,
  product: {
    select: {
      id: true,
      name: true,
      nameEn: true,
      category: { select: { name: true, nameEn: true } },
    },
  },
  variant: { select: { name: true, nameEn: true } },
} as const;

/**
 * Writes everything the plan allows in one transaction: a failure leaves neither items nor
 * products. Item and product ids are computed from the request, so a repeated or concurrent copy of
 * it finds its own records instead of writing them again.
 */
export async function writePlan(
  db: PrismaClient,
  context: ImportContext,
  plan: Planned[]
): Promise<{ report: ImportReport; waiting: LineTask[] }> {
  const { user, listId, request, locale, categories } = context;
  const itemId = (line: number, part = 0) => importRecordId('item', request, line, part);
  const productId = (line: number) => importRecordId('product', request, line);

  return db.$transaction(
    async (tx) => {
      if (!(await lockOwnedList(tx, listId, user.id))) throw new ImportListGoneError();
      const report: ImportReport = { added: [], created: [], unresolved: [] };
      const waiting: LineTask[] = [];
      const reported = (
        name: string,
        category: { name: string; nameEn: string },
        id: string,
        note?: string | null
      ): ImportedProduct => ({
        id,
        name,
        category: localizedName(category, locale),
        ...(note && { note }),
      });

      // The records of an earlier copy of this request.
      const partCount = (task: LineTask) => Math.max(1, task.line.parts.length);
      const ids = plan.map((task) =>
        Array.from({ length: partCount(task) }, (_, part) => itemId(task.index, part))
      );
      const written = new Map(
        (await tx.item.findMany({ where: { id: { in: ids.flat() } }, select: REPORT_SELECT })).map(
          (item) => [item.id, item]
        )
      );
      if (plan.some(({ decision }) => decision.action === 'create')) {
        await lockProductCreation(tx, user);
      }

      for (const [position, task] of plan.entries()) {
        const earlier = ids[position].flatMap((id) => written.get(id) ?? []);
        if (earlier.length > 0) {
          for (const { product, variant, note } of earlier) {
            const name = variant
              ? `${localizedName(product, locale)} (${localizedName(variant, locale)})`
              : localizedName(product, locale);
            const row = reported(name, product.category, product.id, note);
            report.added.push(row);
            if (product.id === productId(task.index)) report.created.push(row);
          }
          continue;
        }

        const add = async (card: ProductCard, note: string | undefined, part = 0) => {
          await tx.item.create({
            data: {
              id: itemId(task.index, part),
              listId,
              productId: card.id,
              variantId: card.matchedVariant?.id ?? null,
              note: note || null,
            },
          });
          report.added.push(reported(cardName(card, locale), card.category, card.id, note));
        };

        let { decision } = task;
        if (task.picked) {
          await add(task.picked, noteOf(task));
          continue;
        }
        if (decision.action === 'create') {
          // Search again under the lock: an earlier line or another request may have created it.
          const { draft, confirmation } = task.choice ?? {};
          const terms = [task.line.name, decision.draft.nameRu, decision.draft.nameEn];
          const [cards, ...draftCards] = await searchManyProducts({
            terms,
            userId: user.id,
            locale,
            db: tx,
          });
          decision = decide({
            name: task.line.name,
            cards,
            draft,
            draftCards: draftCards.flat(),
            confirmation,
          });
        }
        switch (decision.action) {
          case 'use':
            await add(decision.card, noteOf(task));
            break;
          case 'useParts':
            for (const [part, card] of decision.cards.entries()) {
              await add(card, task.line.parts[part].note, part);
            }
            break;
          case 'analyze':
            waiting.push(task);
            break;
          case 'create': {
            const { draft } = decision;
            const category = categories.find(({ id }) => id === draft.categoryId);
            if (!category) {
              report.unresolved.push(issue(task, 'unrecognized'));
              break;
            }
            let created;
            try {
              created = await createProductFromDraft(tx, user, draft, productId(task.index));
            } catch (error) {
              // Thrown before its first write, so the transaction is still usable.
              if (!(error instanceof ProductCreationLimitError)) throw error;
              report.unresolved.push(issue(task, 'limit', [], draftView(draft, context)));
              break;
            }
            const note = noteOf(task);
            await tx.item.create({
              data: {
                id: itemId(task.index),
                listId,
                productId: created.id,
                note: note || null,
              },
            });
            const row = reported(localizedName(created, locale), category, created.id, note);
            report.created.push(row);
            report.added.push(row);
            break;
          }
          default:
            report.unresolved.push(issueOf(task, decision, context));
        }
      }
      return { report, waiting };
    },
    { timeout: WRITE_TIMEOUT_MS, maxWait: 10_000 }
  );
}

/** Lines the AI did not answer for. */
export function unanswered(
  tasks: LineTask[],
  kind: 'unavailable' | 'unknown',
  message: string
): ImportIssue[] {
  return tasks.map((task) => issue(task, kind, [], { message }));
}

// The prompt lists a category with its English name, its local name and a hint; accept the English
// name, the local name or that listed form (with or without the hint), ignoring case and spaces.
function findCategory(categories: Category[], categoryName: string) {
  const normalized = (value: string) => value.trim().toLocaleLowerCase('ru');
  const wanted = normalized(categoryName.replace(/\s+—.*$/u, ''));
  return categories.find((c) =>
    [c.nameEn, c.name, `${c.nameEn} (${c.name})`].some((form) => normalized(form) === wanted)
  );
}

/**
 * Turns the AI answer into proposals for the person. Nothing here is added or created: neither a
 * draft, nor a card its names match, nor a catalogue product the AI pointed at.
 */
export async function proposeParsed(
  context: ImportContext,
  tasks: LineTask[],
  parsed: ParsedShoppingListProduct[],
  shownIds: ReadonlySet<string>
): Promise<ImportIssue[]> {
  const { user, locale, categories } = context;
  // Ids are trusted only when the model was shown them, and only while the user may see them.
  const referred = await visibleProductCards({
    ids: parsed.flatMap(({ existingProductId: id }) => (id && shownIds.has(id) ? [id] : [])),
    userId: user.id,
  });
  type Proposal = {
    task: LineTask;
    draft?: ProductDraft | null;
    card?: ProductCard;
    note?: string;
  };
  const proposals = tasks.flatMap((task, position): Proposal[] => {
    // With one line in the prompt there is nothing to mix up when the number is missing.
    const entries = parsed.filter(
      ({ line }) => (line ?? (tasks.length === 1 ? 1 : null)) === position + 1
    );
    if (entries.length === 0) return [{ task }];
    const { parts } = task.line;
    return entries.map((entry, order) => {
      const category = findCategory(categories, entry.categoryName);
      const draft = category && readDraft({ ...entry, categoryId: category.id });
      const card = entry.existingProductId ? referred.get(entry.existingProductId) : undefined;
      if (entries.length === 1) return { task, draft, card, note: entry.note };
      // Several products in one line: each becomes a line of its own, as typed when possible.
      const text =
        parts.length === entries.length
          ? parts[order].text
          : [entry.nameRu || task.line.text, entry.note].filter(Boolean).join(' ');
      const own = { index: task.index, line: parseImportLine(text) };
      return { task: own, draft, card, note: entry.note };
    });
  });

  const terms = proposals.map(({ task, draft }) =>
    draft ? [task.line.name, draft.nameRu, draft.nameEn] : [task.line.name]
  );
  const found = await searchManyProducts({ terms: terms.flat(), userId: user.id, locale });
  let offset = 0;
  return proposals.map(({ task, draft, card, note: aiNote }, position) => {
    const [cards, ...draftCards] = found.slice(offset, (offset += terms[position].length));
    const note = mergeNotes(noteOf(task), aiNote)?.slice(0, MAX_NOTE_LENGTH);
    const extra = { ...(note && { note }), ...(draft && draftView(draft, context)) };
    const suggested = card ? [card] : [];
    const confirmation = task.choice?.confirmation;
    const decision = decide({
      name: task.line.name,
      cards: draft ? cards : mergeCards(cards, suggested),
      draft: draft || undefined,
      draftCards: [...draftCards.flat(), ...suggested],
      // The person rejected these cards before the draft existed; a draft is still only proposed.
      confirmation: confirmation && { ...confirmation, ...(draft && { draft }) },
    });
    if (decision.action === 'use') return issue(task, 'exact', [decision.card], extra);
    if (decision.action === 'choose') return issue(task, decision.reason, decision.cards, extra);
    return issue(task, draft ? 'new' : 'unrecognized', [], extra);
  });
}
