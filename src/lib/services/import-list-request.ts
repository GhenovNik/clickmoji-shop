import { readGoogleAiAccess } from '@/lib/services/google-ai-access';
import { NextResponse } from 'next/server';
import {
  AI_INPUT_LIMITS,
  AiInputTooLargeError,
  readBoundedJsonBody,
} from '@/lib/ai-input-validation';
import { estimateShoppingListPromptTokens } from '@/lib/ai-pricing';
import { prisma } from '@/lib/prisma';
import { FAMILY_ERROR_TEXT, FamilyError } from '@/lib/family/errors';
import { visibleProductsWhere } from '@/lib/product-visibility';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import { isAdditionTooLong, MAX_NOTE_ADDITION_CHARS, parseImportText } from '@/lib/import-lines';
import {
  IMPORT_REQUEST_TTL_MS,
  importRequestAge,
  type ImportIssue,
  type ImportReport,
} from '@/lib/import-request';
import { selectCatalogForPrompt } from '@/lib/product-name';
import { runTextAiCall } from '@/lib/text-ai-call';
import { textAiErrorCode, textAiErrorLog } from '@/lib/services/text-ai-errors';
import { parseShoppingListText, type ParsedShoppingListProduct } from '@/lib/services/ai-products';
import {
  claimParse,
  deleteExpiredImportSteps,
  importFingerprint,
  ImportReusedError,
  type ImportStep,
  importStorageFullUntil,
  ParseTakenError,
  readImportStep,
  saveParse,
  saveResponse,
  type SavedParse,
  type StoredStep,
  type WrittenLines,
} from '@/lib/services/import-request-store';
import {
  ImportListGoneError,
  ImportProductGoneError,
  type ImportTarget,
} from '@/lib/services/import-target';
import {
  type ImportContext,
  lineTasks,
  type LineTask,
  planLines,
  proposeParsed,
  readLineChoices,
  unanswered,
  writePlan,
} from '@/lib/services/text-import';

// One press in the import window, the same for a personal list and for a list of a family (AGE-2097).
// The target says which list it is; a refusal of the family (`FamilyError`) leaves these functions as
// it is and never becomes another target.

export type ImportUser = { id: string; role: string | null | undefined; isGuest?: boolean };

/** The hourly limit does not allow the call. */
class HourlyLimitError extends Error {
  constructor(readonly resetAt: number) {
    super();
  }
}

function recognitionError(request: Request, outcome: 'failed' | 'unknown') {
  const t = getServerTranslator(getRequestLocale(request));
  const code = outcome === 'failed' ? 'IMPORT_AI_FAILED' : 'IMPORT_AI_UNKNOWN';
  const error = t(outcome === 'failed' ? 'api.import.aiFailed' : 'api.import.aiUnknown');
  return NextResponse.json({ code, error }, { status: 503 });
}

/**
 * Answers one press. `userOf` may refuse the caller, `targetOf` the list named in the body. Whoever
 * may lose the list meanwhile is asked about once more after everything else.
 */
export async function answerListImport(
  request: Request,
  userOf: () => Promise<ImportUser | Response>,
  targetOf: (user: ImportUser, body: Record<string, unknown>) => ImportTarget | Response
): Promise<Response> {
  const locale = getRequestLocale(request);
  // Every message the import window shows is in the request's language.
  const t = getServerTranslator(locale);
  const conflict = (code: string, key: 'requestExpired' | 'requestReused') =>
    NextResponse.json({ code, error: t(`api.import.${key}`) }, { status: 409 });
  try {
    const user = await userOf();
    if (user instanceof Response) return user;

    if (user.isGuest) {
      return NextResponse.json({ error: t('api.aiQuota.guestDisabled') }, { status: 403 });
    }

    const parsedBody = await readBoundedJsonBody({
      request,
      maxBytes: AI_INPUT_LIMITS.IMPORT_TEXT_BODY_MAX_BYTES,
      locale,
      namespace: 'import',
    });
    if (!parsedBody.ok) return parsedBody.response;

    const { text, requestId, choices: rawChoices } = parsedBody.body;

    if (typeof text !== 'string' || text.trim().length === 0) {
      return NextResponse.json({ error: t('api.import.textRequired') }, { status: 400 });
    }

    if (text.length > AI_INPUT_LIMITS.MAX_IMPORT_TEXT_CHARS) {
      return NextResponse.json(
        { error: t('api.import.textTooLong', { max: AI_INPUT_LIMITS.MAX_IMPORT_TEXT_CHARS }) },
        { status: 400 }
      );
    }

    const target = targetOf(user, parsedBody.body);
    if (target instanceof Response) return target;
    const lines = parseImportText(text);
    const choices = readLineChoices(rawChoices, lines);
    const age = importRequestAge(requestId);
    if (choices === null || age === null) {
      return NextResponse.json({ error: t('api.import.invalidRequest') }, { status: 400 });
    }
    if (lines.length === 0) {
      return NextResponse.json({ error: t('api.import.noProductsFound') }, { status: 400 });
    }

    if (Math.abs(age) > IMPORT_REQUEST_TTL_MS) return conflict('IMPORT_EXPIRED', 'requestExpired');

    const tasks = lineTasks(lines, choices);
    if (tasks.some(({ line, choice }) => isAdditionTooLong(line, choice?.note))) {
      return NextResponse.json(
        { error: t('api.import.noteTooLong', { max: MAX_NOTE_ADDITION_CHARS }) },
        { status: 400 }
      );
    }
    const refusal = target.refuseInput?.(text, tasks);
    if (refusal) return refusal;
    const step = {
      userId: user.id,
      requestId: requestId as string,
      fingerprint: importFingerprint(target.key, tasks),
    };
    const answer = await runStep(request, user, target, step, tasks);
    // Nothing waits after this statement: what is shown is what it has seen.
    if (!answer.completed || !target.check) {
      await target.checkShown?.();
      return answer.response;
    }
    return await target.check().then(() => answer.response, answer.completed);
  } catch (error) {
    if (error instanceof FamilyError) throw error;
    if (error instanceof ImportReusedError) return conflict('IMPORT_REUSED', 'requestReused');
    if (error instanceof ImportListGoneError) {
      return NextResponse.json({ error: t('api.import.listNotFound') }, { status: 404 });
    }
    console.error('Error importing list:', textAiErrorCode(error));
    return NextResponse.json({ error: t('api.import.importFailed') }, { status: 500 });
  }
}

/**
 * The answer of a step. `completed` is there when lines needed the AI: what is said instead when the
 * check of the list refuses. It throws whatever does not leave the step anything to tell.
 */
type StepAnswer = { response: Response; completed?: (refusal: unknown) => Response };

function reportBody(
  t: ReturnType<typeof getServerTranslator>,
  { added, created, unresolved }: ImportReport,
  issues: ImportIssue[],
  emojiOffer: unknown
) {
  const all = [...unresolved, ...issues].sort((a, b) => a.line - b.line);
  return {
    message: t('api.import.summary', {
      added: added.length,
      created: created.length,
      unresolved: all.length,
    }),
    results: { added, created, unresolved: all, ...(emojiOffer ? { emojiOffer } : {}) },
  };
}

async function runStep(
  request: Request,
  user: ImportUser,
  target: ImportTarget,
  step: ImportStep,
  tasks: LineTask[]
): Promise<StepAnswer> {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  // The list was completed meanwhile. That refuses what is left, not the rows of this step.
  const refusedLines =
    ({ report, waiting }: WrittenLines) =>
    (error: unknown): ImportIssue[] => {
      const nothingElse = report.added.length === 0 && report.unresolved.length === 0;
      const completed = error instanceof FamilyError && error.code === 'LIST_COMPLETED';
      if (nothingElse || !completed) throw error;
      const message = t(`family.errors.${FAMILY_ERROR_TEXT[error.code]}`);
      const left = waiting.map((index) => tasks[index]);
      return unanswered(left, 'unavailable', message);
    };
  const completedAnswer = (written: WrittenLines, emojiOffer: unknown) => (error: unknown) =>
    NextResponse.json(reportBody(t, written.report, refusedLines(written)(error), emojiOffer));
  // It was right when it was stored; what the AI proposed in it ends with the list.
  const storedAnswer = (
    written: WrittenLines,
    response: { results?: { emojiOffer?: unknown } }
  ): StepAnswer => ({
    response: NextResponse.json(response),
    ...(written.waiting.length > 0 && {
      completed: completedAnswer(written, response.results?.emojiOffer),
    }),
  });
  const stored = await readImportStep(step);
  if (stored?.response) return storedAnswer(stored.written, stored.response);

  await target.enter(stored !== null);
  if (!stored) {
    const fullUntil = await importStorageFullUntil(user.id);
    if (fullUntil !== null) return { response: rateLimitResponse(fullUntil, locale) };
  }

  const categories = await prisma.category.findMany({
    select: { id: true, name: true, nameEn: true, nameEs: true, order: true },
    orderBy: { order: 'asc' },
  });
  const context: ImportContext = {
    target,
    step,
    locale,
    categories,
  };

  // The existing cards and confirmed products are committed before the AI is called.
  const done = stored ?? (await writeStep(context, tasks));
  if (done instanceof Response) return { response: done };
  if (done.response) return storedAnswer(done.written, done.response);

  // From here on the list may have new rows, so no failure may hide them behind a general error.
  const { report } = done.written;
  const waiting = done.written.waiting.map((index) => tasks[index]);
  const onlyAi = report.added.length === 0 && report.unresolved.length === 0;
  let answered: WaitingAnswer = { issues: [], final: true };
  if (waiting.length > 0) {
    const tried = await answerWaiting({
      request,
      user,
      context,
      tasks: waiting,
      stored: done,
      onlyAi,
    }).catch((error: unknown) => ({ issues: refusedLines(done.written)(error), final: false }));
    if (tried instanceof Response) return { response: tried };
    answered = tried;
  }

  if (done.ownWrite && report.added.length > 0) {
    try {
      await target.recordAdded?.();
    } catch {
      // Recording analytics must not change the import result.
    }
  }

  const createdIds = report.created.map((product) => product.id);
  const emojiOffer = createdIds.length > 0 ? await target.offerPictures(createdIds) : undefined;
  const body = reportBody(t, report, answered.issues, emojiOffer);
  if (waiting.length === 0) {
    await saveResponse(step, body);
    return { response: NextResponse.json(body) };
  }
  // What the AI proposed is kept as the answer, and shown, only while it may still be added.
  const completed = completedAnswer(done.written, emojiOffer);
  if (answered.final) {
    try {
      await saveResponse(step, body, target.saveWhileOpen);
    } catch (error) {
      return { response: completed(error) };
    }
  }
  return { response: NextResponse.json(body), completed };
}

/** An answer with a refusal or an unknown outcome is not the last one of the step. */
type WaitingAnswer = { issues: ImportIssue[]; final: boolean };

/** The lines that need the AI: a refusal, or what the person is shown for each of them. */
async function answerWaiting({
  request,
  user,
  context,
  tasks,
  stored,
  onlyAi,
}: {
  request: Request;
  user: ImportUser;
  context: ImportContext;
  tasks: LineTask[];
  stored: StoredStep;
  /** The step has nothing else to report. */
  onlyAi: boolean;
}): Promise<WaitingAnswer | Response> {
  const t = getServerTranslator(context.locale);
  // Also before the saved result of an earlier copy is used.
  await context.target.check?.();
  const parsed = await parseWithAi({ onlyAi, user, context, tasks, stored });
  const notAnswered = (kind: 'unavailable' | 'unknown', message: string): WaitingAnswer => ({
    issues: unanswered(tasks, kind, message),
    final: false,
  });
  if (parsed instanceof Response) {
    // Nothing else to report: the refusal itself is the answer, as it always was.
    if (onlyAi) return parsed;
    const body: { error?: unknown } = await parsed.json();
    return notAnswered(
      'unavailable',
      typeof body.error === 'string' ? body.error : t('api.import.aiUnavailable')
    );
  }
  if (parsed === 'unknown' || parsed === 'failed') {
    if (onlyAi) return recognitionError(request, parsed);
    return notAnswered('unknown', t('api.import.aiUnknown'));
  }
  try {
    const shownIds = new Set(parsed.parse.shownIds);
    return {
      issues: await proposeParsed(context, tasks, parsed.parse.products, shownIds),
      final: parsed.saved,
    };
  } catch (error) {
    // With a saved result a repeat of the step shows it, and the window keeps the id.
    if (onlyAi && parsed.saved) throw error;
    console.error('Error searching for the parsed lines:', textAiErrorCode(error));
    if (onlyAi) return recognitionError(request, 'unknown');
    return parsed.saved
      ? notAnswered('unavailable', t('api.import.aiUnavailable'))
      : notAnswered('unknown', t('api.import.aiUnknown'));
  }
}

/**
 * A write that met a deleted product has written nothing. It runs again from the search, where the
 * product is one that does not exist, so the line gets the answer of such a product (AGE-2090).
 */
async function whileProductsGo<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof ImportProductGoneError) || attempt === 3) throw error;
    }
  }
}

/** Searches for the lines and writes what may be written; the first step that can change the list. */
async function writeStep(
  context: ImportContext,
  tasks: LineTask[]
): Promise<StoredStep | Response> {
  let searched = false;
  try {
    const written = await whileProductsGo(async () => {
      searched = false;
      const plan = await planLines(context, tasks);
      searched = true;
      return writePlan(context, plan);
    });
    if (written.ownWrite) await deleteExpiredImportSteps();
    return written;
  } catch (error) {
    // The step may be written all the same: by another copy, or when the answer to COMMIT was lost.
    const stored = await readImportStep(context.step).catch((reason: unknown) => {
      if (reason instanceof ImportReusedError) throw reason;
      return null;
    });
    if (stored) return stored;
    // A product that vanished under every attempt: nothing is written, and that is no 500.
    if (searched && !(error instanceof ImportProductGoneError)) throw error;
    console.error('Error searching for the imported lines:', textAiErrorCode(error));
    const t = getServerTranslator(context.locale);
    return NextResponse.json(
      { code: 'IMPORT_SEARCH_FAILED', error: t('api.import.searchFailed') },
      { status: 503 }
    );
  }
}

/**
 * At most one paid request for all lines without a match; throws nothing but a refusal of the family.
 * A `Response` is a refusal before the provider. Only a recorded terminal failure lets the window
 * retire a lost request id.
 */
async function parseWithAi({
  onlyAi,
  user,
  context,
  tasks,
  stored,
}: {
  onlyAi: boolean;
  user: ImportUser;
  context: ImportContext;
  tasks: LineTask[];
  stored: StoredStep;
}): Promise<{ parse: SavedParse; saved: boolean } | Response | 'unknown' | 'failed'> {
  const { target, categories, step, locale } = context;
  const t = getServerTranslator(locale);

  const known = ({ parse, parseStarted }: StoredStep) => {
    if (!parse) return parseStarted ? ('unknown' as const) : null;
    return 'failed' in parse ? ('failed' as const) : { parse, saved: true };
  };
  const before = known(stored);
  if (before) return before;

  // Only the claim owner can record a terminal outcome. Never promote an ambiguous save
  // to failure: a repeat must still be able to pick up the original result.
  const failed = async (): Promise<'failed' | 'unknown'> =>
    onlyAi && (await saveParse(step, { failed: true })) ? 'failed' : 'unknown';

  /** Nobody was called by this copy. Another one may have started the call meanwhile. */
  const refuse = async (response: Response) => {
    const now = await readImportStep(step).catch(() => null);
    return (now && known(now)) ?? response;
  };
  let dispatched = false;
  // The quota and the budget have agreed by now; without the claim both are given back. The hourly
  // limit cannot give a unit back, so it is asked last and only by the copy that makes the call.
  const claim = async () => {
    await claimParse(step, async () => {
      const hourly = await checkRateLimit({
        key: `ai:import:${user.id}`,
        limit: 10,
        windowMs: 60 * 60 * 1000, // 10 AI calls per hour
      });
      if (!hourly.allowed) throw new HourlyLimitError(hourly.resetAt);
    });
    dispatched = true;
    // The claim waited for the database and the limit. After this answer nothing waits any more.
    await target.check?.();
  };
  try {
    const access = readGoogleAiAccess('text');
    if (!access) {
      return NextResponse.json({ error: t('api.import.aiNotConfigured') }, { status: 500 });
    }
    if (categories.length === 0) {
      return NextResponse.json({ error: t('api.import.noCategories') }, { status: 400 });
    }

    // The model may point at a catalogue product it was shown, for example by a synonym the
    // dictionary lacks. A card the person has just rejected is not shown to it again.
    const rejected = new Set(tasks.flatMap(({ choice }) => choice?.confirmation?.rejected ?? []));
    const categoryName = new Map(categories.map((category) => [category.id, category.name]));
    const visible = await prisma.product.findMany({
      where: visibleProductsWhere(target.scope),
      select: { id: true, name: true, nameEn: true, categoryId: true },
      orderBy: { createdAt: 'asc' },
    });
    const lines = tasks.map(({ line }) => line.text);
    const catalog = selectCatalogForPrompt(
      visible
        .filter((product) => !rejected.has(product.id))
        .map(({ categoryId, ...product }) => ({
          ...product,
          categoryName: categoryName.get(categoryId) ?? '',
        })),
      lines.join('\n')
    );

    const analysis = await runTextAiCall(
      { id: user.id, role: user.role, isGuest: user.isGuest },
      locale,
      () =>
        parseShoppingListText({
          apiKey: access.mode === 'api-key' ? access.apiKey : undefined,
          lines,
          categories,
          catalog,
          claim,
          beforeRetry: target.check,
        }),
      {
        maxPromptTokens: estimateShoppingListPromptTokens({ lines, categories, catalog }),
        beforeOperation: target.check,
      }
    );
    if (analysis instanceof Response) return dispatched ? failed() : await refuse(analysis);

    const { products } = analysis;
    const parse = { products, shownIds: catalog.map((product) => product.id) };
    await target.check?.();
    return { parse, saved: await saveParse(step, parse) };
  } catch (error) {
    // The right to the list has ended; nothing of the step is reported as an outcome of the AI.
    if (error instanceof FamilyError) throw error;
    if (dispatched) {
      console.error('Import AI call ended without a result:', textAiErrorLog(error));
      return failed();
    }
    if (error instanceof HourlyLimitError) {
      return refuse(rateLimitResponse(error.resetAt, locale));
    }
    if (error instanceof ParseTakenError) {
      const now = await readImportStep(step).catch(() => null);
      return (now && known(now)) ?? 'unknown';
    }
    console.error('Import AI call was not started:', textAiErrorLog(error));
    const tooLarge = error instanceof AiInputTooLargeError;
    const message = t(tooLarge ? 'api.import.payloadTooLarge' : 'api.import.aiUnavailable');
    return refuse(NextResponse.json({ error: message }, { status: tooLarge ? 413 : 503 }));
  }
}
