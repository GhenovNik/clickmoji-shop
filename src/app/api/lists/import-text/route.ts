import { NextResponse } from 'next/server';
import {
  AI_INPUT_LIMITS,
  AiInputTooLargeError,
  CATEGORY_ID_PATTERN,
  readBoundedJsonBody,
} from '@/lib/ai-input-validation';
import { estimateShoppingListPromptTokens } from '@/lib/ai-pricing';
import { prisma } from '@/lib/prisma';
import { getGuestIdFromRequest, recordFunnelEvent } from '@/lib/funnel';
import { requireUser } from '@/lib/auth-guards';
import { visibleProductsWhere } from '@/lib/product-visibility';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import { markLocalizedApiError } from '@/lib/api-error-source';
import { parseImportText } from '@/lib/import-lines';
import {
  IMPORT_REQUEST_TTL_MS,
  importRequestAge,
  type ImportIssue,
  type ImportReport,
} from '@/lib/import-request';
import { selectCatalogForPrompt } from '@/lib/product-name';
import { runTextAiCall } from '@/lib/text-ai-call';
import { textAiErrorCode } from '@/lib/services/text-ai-errors';
import { parseShoppingListText, type ParsedShoppingListProduct } from '@/lib/services/ai-products';
import { offerPendingEmoji } from '@/lib/services/pending-emoji';
import {
  importFingerprint,
  importRequestStore,
  type ImportRequestStore,
} from '@/lib/services/import-request-store';
import {
  type ImportContext,
  ImportListGoneError,
  lineTasks,
  type LineTask,
  planLines,
  proposeParsed,
  readLineChoices,
  unanswered,
  writePlan,
} from '@/lib/services/text-import';

export const maxDuration = 60;

type SavedParse = { products: ParsedShoppingListProduct[]; shownIds: string[] };
type WrittenLines = { report: ImportReport; waiting: number[] };
const isSavedParse = (value: unknown): value is SavedParse => {
  const { products, shownIds } = (value ?? {}) as Partial<SavedParse>;
  return Array.isArray(products) && Array.isArray(shownIds);
};

// Every error this handler returns (guard, body limits, rate limit, AI quota, its own checks) is
// marked, so the import window can tell them from a gateway's JSON error.
export async function POST(request: Request) {
  return markLocalizedApiError(await importListText(request));
}

async function importListText(request: Request) {
  const locale = getRequestLocale(request);
  // Every message the import window shows is in the request's language.
  const t = getServerTranslator(locale);
  const conflict = (code: string, key: 'requestExpired' | 'requestReused') =>
    NextResponse.json({ code, error: t(`api.import.${key}`) }, { status: 409 });
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { user } = guard.session;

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

    const { text, listId: rawListId, requestId, choices: rawChoices } = parsedBody.body;

    if (typeof text !== 'string' || text.trim().length === 0) {
      return NextResponse.json({ error: t('api.import.textRequired') }, { status: 400 });
    }

    if (text.length > AI_INPUT_LIMITS.MAX_IMPORT_TEXT_CHARS) {
      return NextResponse.json(
        { error: t('api.import.textTooLong', { max: AI_INPUT_LIMITS.MAX_IMPORT_TEXT_CHARS }) },
        { status: 400 }
      );
    }

    if (typeof rawListId !== 'string' || rawListId.trim().length === 0) {
      return NextResponse.json({ error: t('api.import.listIdRequired') }, { status: 400 });
    }
    const listId = rawListId.trim();
    const lineCount = parseImportText(text).length;
    const choices = readLineChoices(rawChoices, lineCount);
    const age = importRequestAge(requestId);
    if (!CATEGORY_ID_PATTERN.test(listId) || choices === null || age === null) {
      return NextResponse.json({ error: t('api.import.invalidRequest') }, { status: 400 });
    }
    if (lineCount === 0) {
      return NextResponse.json({ error: t('api.import.noProductsFound') }, { status: 400 });
    }

    if (Math.abs(age) > IMPORT_REQUEST_TTL_MS) return conflict('IMPORT_EXPIRED', 'requestExpired');

    // Verify list belongs to user
    const list = await prisma.list.findUnique({ where: { id: listId, userId: user.id } });
    if (!list) {
      return NextResponse.json({ error: t('api.import.listNotFound') }, { status: 404 });
    }

    const id = requestId as string;
    const fingerprint = importFingerprint(listId, text, choices);
    const store = importRequestStore(user.id, id);
    const opened = await store.open(fingerprint);
    if (opened.state === 'reused') return conflict('IMPORT_REUSED', 'requestReused');
    if (opened.state === 'limited') return rateLimitResponse(opened.resetAt, locale);
    if (opened.state === 'done') return NextResponse.json(opened.response);

    const categories = await prisma.category.findMany({
      select: { id: true, name: true, nameEn: true, order: true },
      orderBy: { order: 'asc' },
    });

    const context: ImportContext = {
      user: { id: user.id, role: user.role },
      listId,
      request: { userId: user.id, id, fingerprint },
      locale,
      categories,
    };

    const tasks = lineTasks(text, choices);
    let written = store.written<WrittenLines>();
    if (!written) {
      let plan: Awaited<ReturnType<typeof planLines>>;
      try {
        plan = await planLines(context, tasks);
      } catch (error) {
        console.error('Error searching for the imported lines:', textAiErrorCode(error));
        return NextResponse.json(
          { code: 'IMPORT_SEARCH_FAILED', error: t('api.import.searchFailed') },
          { status: 503 }
        );
      }
      // The existing cards and confirmed products are committed before the AI is called. A repeat
      // starts after this step: writing again would bring back what the person has removed.
      const outcome = await store.writeOnce(async (): Promise<WrittenLines> => {
        const { report, waiting } = await writePlan(prisma, context, plan);
        return { report, waiting: waiting.map(({ index }) => index) };
      });
      // Another copy may have finished during the search: its answer is the answer.
      if (!outcome.written) return NextResponse.json(outcome.response);
      written = outcome.written;
    }
    const { report } = written;
    const waiting = written.waiting.map((index) => tasks[index]);

    const onlyAi = report.added.length === 0 && report.unresolved.length === 0;
    if (waiting.length > 0) {
      const parsed = await parseWithAi({ request, user, context, tasks: waiting, store });
      if (parsed instanceof Response) {
        // Nothing else to report: the refusal itself is the answer, as it always was.
        if (onlyAi) return parsed;
        const body: { error?: unknown } = await parsed.json();
        const message = typeof body.error === 'string' ? body.error : t('api.import.aiUnavailable');
        report.unresolved.push(...unanswered(waiting, 'unavailable', message));
      } else if (parsed === 'unknown') {
        report.unresolved.push(...unanswered(waiting, 'unknown', t('api.import.aiUnknown')));
      } else {
        report.unresolved.push(
          ...(await proposeParsed(context, waiting, parsed.products, new Set(parsed.shownIds)))
        );
      }
    }
    report.unresolved.sort((a, b) => a.line - b.line);

    if (report.added.length > 0) {
      try {
        await recordFunnelEvent({
          type: 'ITEM_ADD',
          userId: user.id,
          guestId: getGuestIdFromRequest(request),
        });
      } catch {
        // Recording analytics must not change the import result.
      }
    }

    const response = {
      message: t('api.import.summary', {
        added: report.added.length,
        created: report.created.length,
        unresolved: report.unresolved.length,
      }),
      results: {
        ...report,
        ...(report.created.length > 0 && {
          emojiOffer: await offerPendingEmoji(
            user.id,
            report.created.map((product) => product.id),
            listId
          ),
        }),
      },
    };
    const final = !report.unresolved.some(({ kind }: ImportIssue) =>
      ['unavailable', 'unknown'].includes(kind)
    );
    if (final) await store.saveResponse(fingerprint, response);
    return NextResponse.json(response);
  } catch (error) {
    if (error instanceof ImportListGoneError) {
      return NextResponse.json({ error: t('api.import.listNotFound') }, { status: 404 });
    }
    if (error instanceof AiInputTooLargeError) {
      return NextResponse.json({ error: t('api.import.payloadTooLarge') }, { status: 413 });
    }
    console.error('Error importing list:', textAiErrorCode(error));
    return NextResponse.json({ error: t('api.import.importFailed') }, { status: 500 });
  }
}

/**
 * One paid call for all lines without a match. A `Response` is a refusal before or by the
 * provider; `unknown` means that a call was started and its result is not available.
 */
async function parseWithAi({
  request,
  user,
  context,
  tasks,
  store,
}: {
  request: Request;
  user: { id: string; role?: string | null; isGuest?: boolean };
  context: ImportContext;
  tasks: LineTask[];
  store: ImportRequestStore;
}): Promise<SavedParse | Response | 'unknown'> {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  const { categories } = context;

  const claim = await store.claimParse(isSavedParse);
  if (claim.state === 'done') return claim.result;
  if (claim.state === 'unknown') return 'unknown';

  let dispatched = false;
  const refuse = async (response: Response) => {
    // Once the provider was called the claim stays: a repeat must not pay on its own.
    if (!dispatched) await store.releaseParse();
    return response;
  };
  try {
    const userLimit = await checkRateLimit({
      key: `ai:import:${user.id}`,
      limit: 10,
      windowMs: 60 * 60 * 1000, // 10 AI calls per hour
    });
    if (!userLimit.allowed) return await refuse(rateLimitResponse(userLimit.resetAt, locale));

    const apiKey = process.env.GOOGLE_GENAI_API_KEY || process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return await refuse(
        NextResponse.json({ error: t('api.import.aiNotConfigured') }, { status: 500 })
      );
    }
    if (categories.length === 0) {
      return await refuse(
        NextResponse.json({ error: t('api.import.noCategories') }, { status: 400 })
      );
    }

    // The model may point at a catalogue product it was shown, for example by a synonym the
    // dictionary lacks. A card the person has just rejected is not shown to it again.
    const rejected = new Set(tasks.flatMap(({ choice }) => choice?.confirmation?.rejected ?? []));
    const categoryName = new Map(categories.map((category) => [category.id, category.name]));
    const visible = await prisma.product.findMany({
      where: visibleProductsWhere(user.id),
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
      () => {
        dispatched = true;
        return parseShoppingListText({ apiKey, lines, categories, catalog });
      },
      { maxPromptTokens: estimateShoppingListPromptTokens({ lines, categories, catalog }) }
    );
    if (analysis instanceof Response) return await refuse(analysis);

    const result = { products: analysis.products, shownIds: catalog.map((product) => product.id) };
    await store.saveParse(result);
    return result;
  } catch (error) {
    if (!dispatched) await store.releaseParse();
    if (!dispatched || error instanceof AiInputTooLargeError) throw error;
    console.error('Import AI call ended without a result:', textAiErrorCode(error));
    return 'unknown';
  }
}
