import type { PrismaClient } from '@prisma/client';
import { CATEGORY_ID_PATTERN } from '@/lib/ai-input-validation';
import { localizedName } from '@/lib/catalog-name';
import {
  additionTo,
  noteFor,
  parseImportLine,
  parseImportText,
  type ImportLine,
  type ImportPart,
} from '@/lib/import-lines';
import type {
  ImportedProduct,
  ImportIssue,
  ImportLineChoice,
  ImportReport,
} from '@/lib/import-request';
import { lockOwnedList } from '@/lib/list-lock';
import type { CatalogLocale } from '@/lib/product-image';
import { cardName, cardNames, type ProductCard } from '@/lib/product-card';
import { decide, mergeCards, type Decision, type ProductDraft } from '@/lib/product-choice';
import { mergeNotes } from '@/lib/product-name';
import type { ParsedShoppingListProduct } from '@/lib/services/ai-products';
import {
  beginImportWrite,
  finishImportWrite,
  readImportStep,
  type ImportStep,
  type StoredStep,
} from '@/lib/services/import-request-store';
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

const WRITE_TIMEOUT_MS = 30_000;

type Category = { id: string; name: string; nameEn: string; nameEs?: string | null };
export type ImportContext = {
  user: { id: string; role: string | null | undefined };
  listId: string;
  step: ImportStep;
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

const draftNames = ({ nameRu, nameEn }: ProductDraft) => [nameRu, nameEn];

type Search = (terms: string[]) => Promise<ProductCard[][]>;
const exactOnly = (cards: ProductCard[]) => cards.filter(({ match }) => match === 'exact');

type Found = { cards: ProductCard[]; draftCards?: [ProductCard[], ProductCard[]] };

/**
 * The cards of every line or part, and of both names of its draft. A cut of meat (AGE-2096, FR-5)
 * without an exact card for the words as typed gets the exact cards of the animal and the cut
 * together, else those of the animal; `noteFor` then keeps the cut in the note.
 */
async function searchNames(
  search: Search,
  wanted: Array<{ part: ImportPart; draft?: ProductDraft | null }>
): Promise<Found[]> {
  const terms = wanted.map(({ part, draft }) => [part.name, ...(draft ? draftNames(draft) : [])]);
  const byName = await search(terms.flat());
  let offset = 0;
  const found = terms.map((names): Found => {
    const [cards, ru, en] = byName.slice(offset, (offset += names.length));
    return { cards, ...(names.length === 3 && { draftCards: [ru, en] }) };
  });

  const cuts = wanted.flatMap(({ part: { cut } }, index) =>
    cut && exactOnly(found[index].cards).length === 0 ? [{ cut, target: found[index] }] : []
  );
  if (cuts.length === 0) return found;
  const byCut = await search(cuts.flatMap(({ cut }) => [...cut.whole, cut.animal.ru]));
  offset = 0;
  for (const { cut, target } of cuts) {
    const whole = exactOnly(mergeCards(...byCut.slice(offset, (offset += cut.whole.length))));
    const animal = exactOnly(byCut[offset++]);
    if (whole.length + animal.length > 0) target.cards = whole.length > 0 ? whole : animal;
  }
  return found;
}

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
  const search: Search = (terms) => searchManyProducts({ terms, userId: user.id, locale });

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

  const found = await searchNames(
    search,
    tasks.map(({ line, choice }) => ({ part: line, draft: choice?.draft }))
  );

  // The parts of a line are candidates only while the whole line has no exact card.
  const split = tasks.map(({ line, choice }, index) =>
    choice?.single || exactOnly(found[index].cards).length > 0 ? [] : line.parts
  );
  const partsFound = await searchNames(
    search,
    split.flat().map((part) => ({ part }))
  );
  let offset = 0;
  return tasks.map((task, index) => {
    const parts = partsFound.slice(offset, (offset += split[index].length));
    const { draft, confirmation } = task.choice ?? {};
    const decision = decide({
      name: task.line.name,
      ...found[index],
      ...(parts.length > 0 && { parts: parts.map(({ cards }) => cards) }),
      draft,
      confirmation,
    });
    return { ...task, decision, picked: pickedCard(task) };
  });
}

function issue(
  task: LineTask,
  kind: ImportIssue['kind'],
  cards: ProductCard[] = [],
  extra: Partial<ImportIssue> = {}
): ImportIssue {
  const { line, choice } = task;
  const addition = additionTo(line.text, extra.addition ?? choice?.note);
  // For a card the note depends on the card, so it is made when one is taken.
  const note = extra.draft ? noteFor(line, draftNames(extra.draft), addition) : line.note;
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
    addition: addition || undefined,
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

/**
 * Writes everything the plan allows, and the mark that the step is written, in one transaction: a
 * failure leaves neither. When another copy has written the step, gives what that copy has done.
 */
export async function writePlan(
  db: PrismaClient,
  context: ImportContext,
  plan: Planned[]
): Promise<StoredStep> {
  const { user, listId, step, locale, categories } = context;

  return db.$transaction(
    async (tx) => {
      if (!(await beginImportWrite(tx, step))) {
        const earlier = await readImportStep(step, tx);
        if (!earlier) throw new Error('The import step has disappeared');
        return earlier;
      }
      if (!(await lockOwnedList(tx, listId, user.id))) throw new ImportListGoneError();
      const report: ImportReport = { added: [], created: [], unresolved: [] };
      const waiting: number[] = [];
      const reported = (
        name: string,
        category: { name: string; nameEn: string; nameEs?: string | null },
        id: string,
        note?: string | null
      ): ImportedProduct => ({
        id,
        name,
        category: localizedName(category, locale),
        ...(note && { note }),
      });

      if (plan.some(({ decision }) => decision.action === 'create')) {
        await lockProductCreation(tx, user);
      }

      for (const task of plan) {
        // The only place where an import writes a row: its note is made here from the line itself.
        const write = async (
          line: ImportPart,
          product: { id: string; matchedVariant?: { id: string } | null },
          names: string[],
          addition?: string
        ) => {
          const note = noteFor(line, names, addition);
          const variantId = product.matchedVariant?.id ?? null;
          await tx.item.create({
            data: { listId, productId: product.id, variantId, note: note ?? null },
          });
          return note;
        };
        const add = async (card: ProductCard, line: ImportPart, addition?: string) => {
          const note = await write(line, card, cardNames(card), addition);
          report.added.push(reported(cardName(card, locale), card.category, card.id, note));
        };

        let { decision } = task;
        if (task.picked) {
          await add(task.picked, task.line, task.choice?.note);
          continue;
        }
        if (decision.action === 'create') {
          // Search again under the lock: an earlier line or another request may have created it.
          const { draft, confirmation } = task.choice ?? {};
          const search: Search = (terms) =>
            searchManyProducts({ terms, userId: user.id, locale, db: tx });
          const [found] = await searchNames(search, [{ part: task.line, draft: decision.draft }]);
          decision = decide({ name: task.line.name, ...found, draft, confirmation });
        }
        switch (decision.action) {
          case 'use':
            await add(decision.card, task.line, task.choice?.note);
            break;
          case 'useParts':
            for (const [part, card] of decision.cards.entries()) {
              await add(card, task.line.parts[part]);
            }
            break;
          case 'analyze':
            waiting.push(task.index);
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
              created = await createProductFromDraft(tx, user, draft);
            } catch (error) {
              // Thrown before its first write, so the transaction is still usable.
              if (!(error instanceof ProductCreationLimitError)) throw error;
              report.unresolved.push(issue(task, 'limit', [], draftView(draft, context)));
              break;
            }
            const names = draftNames(draft);
            const note = await write(task.line, created, names, task.choice?.note);
            const row = reported(localizedName(created, locale), category, created.id, note);
            report.created.push(row);
            report.added.push(row);
            break;
          }
          default:
            report.unresolved.push(issueOf(task, decision, context));
        }
      }
      const written = { report, waiting };
      await finishImportWrite(tx, step, written);
      return { written, parseStarted: false, parse: null, response: null, ownWrite: true };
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
      // Several products in one line. Each becomes a line of its own only when the line itself has
      // as many parts; else each keeps the whole line, because the AI's words may leave some out.
      const own: LineTask =
        parts.length === entries.length
          ? { index: task.index, line: parseImportLine(parts[order].text) }
          : { ...task, choice: { ...task.choice, line: task.index, single: true } };
      return { task: own, draft, card, note: entry.note };
    });
  });

  const search: Search = (terms) => searchManyProducts({ terms, userId: user.id, locale });
  const found = await searchNames(
    search,
    proposals.map(({ task, draft }) => ({ part: task.line, draft }))
  );
  return proposals.map(({ task, draft, card, note: aiNote }, position) => {
    const { cards, draftCards } = found[position];
    const addition = mergeNotes(task.choice?.note, aiNote);
    const extra = { addition, ...(draft && draftView(draft, context)) };
    const suggested = card ? [card] : [];
    const confirmation = task.choice?.confirmation;
    const decision = decide({
      name: task.line.name,
      cards: draft ? cards : mergeCards(cards, suggested),
      draft: draft || undefined,
      draftCards,
      suggestedCards: suggested,
      // The person rejected these cards before the draft existed; a draft is still only proposed.
      confirmation: confirmation && { ...confirmation, ...(draft && { draft }) },
    });
    if (decision.action === 'use') return issue(task, 'exact', [decision.card], extra);
    if (decision.action === 'choose') return issue(task, decision.reason, decision.cards, extra);
    return issue(task, draft ? 'new' : 'unrecognized', [], extra);
  });
}
