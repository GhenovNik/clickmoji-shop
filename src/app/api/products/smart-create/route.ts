import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/auth-guards';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import {
  AI_INPUT_LIMITS,
  AiInputTooLargeError,
  CATEGORY_ID_PATTERN,
  readBoundedJsonBody,
} from '@/lib/ai-input-validation';
import { estimateSmartProductPromptTokens } from '@/lib/ai-pricing';
import { decide, type Decision, type ProductDraft } from '@/lib/product-choice';
import type { ProposedProductDraft } from '@/lib/smart-create';
import { runTextAiCall } from '@/lib/text-ai-call';
import { textAiErrorCode, textAiErrorLog } from '@/lib/services/text-ai-errors';
import { analyzeSmartProduct } from '@/lib/services/ai-products';
import { offerPendingEmoji } from '@/lib/services/pending-emoji';
import {
  createProductFromDraft,
  decideByName,
  lockProductCreation,
  PRODUCT_CREATION_LIMIT,
  ProductCreationLimitError,
  readConfirmation,
  readDraft,
  readDraftName,
  readSmartDraft,
  readSpanishName,
} from '@/lib/services/product-creation';
import { searchManyProducts } from '@/lib/services/product-search';

export const maxDuration = 60;

export async function POST(request: Request) {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const dbUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, role: true, createdProductsCount: true, isGuest: true },
    });

    if (!dbUser) {
      return NextResponse.json({ error: t('api.products.userNotFound') }, { status: 404 });
    }

    if (dbUser.isGuest || session.user.isGuest) {
      return NextResponse.json({ error: t('api.aiQuota.guestDisabled') }, { status: 403 });
    }

    const parsedBody = await readBoundedJsonBody({
      request,
      maxBytes: AI_INPUT_LIMITS.SMART_CREATE_BODY_MAX_BYTES,
      locale,
      namespace: 'products',
    });
    if (!parsedBody.ok) return parsedBody.response;

    const { productName: rawProductName, categoryId: rawCategoryId } = parsedBody.body;

    if (typeof rawProductName !== 'string' || rawProductName.trim().length === 0) {
      return NextResponse.json({ error: t('api.products.nameRequired') }, { status: 400 });
    }
    const productName = rawProductName.trim();
    if (productName.length > AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH) {
      return NextResponse.json(
        { error: t('api.products.nameTooLong', { max: AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH }) },
        { status: 400 }
      );
    }

    let categoryId: string | undefined;
    if (rawCategoryId !== undefined && rawCategoryId !== null && rawCategoryId !== '') {
      if (typeof rawCategoryId !== 'string' || !CATEGORY_ID_PATTERN.test(rawCategoryId.trim())) {
        return NextResponse.json({ error: t('api.products.invalidCategoryId') }, { status: 400 });
      }
      categoryId = rawCategoryId.trim();
    }

    const readOwnDraft = (value: unknown) => readSmartDraft(value, productName);
    const draft = readOwnDraft(parsedBody.body.draft);
    if (draft === null) {
      return NextResponse.json({ error: t('api.products.invalidRequest') }, { status: 400 });
    }
    const confirmation = readConfirmation(parsedBody.body.confirmation, readOwnDraft);
    // In the Spanish interface the typed name is proposed with the draft and saved only with it.
    const typedSpanish = locale === 'es' ? readSpanishName(productName) : null;

    // What was asked for but not created: the cards to choose from, or a request to confirm.
    const answer = (decision: Decision, shownDraft?: ProposedProductDraft) => {
      if (decision.action === 'use') {
        return NextResponse.json({
          exists: true,
          product: decision.card,
          message: t('api.products.alreadyExists'),
        });
      }
      const choose = decision.action === 'choose';
      return NextResponse.json(
        {
          code: choose ? 'PRODUCT_CHOICE_REQUIRED' : 'PRODUCT_CONFIRMATION_REQUIRED',
          error: t(choose ? 'api.products.choiceRequired' : 'api.products.confirmationRequired'),
          cards: choose ? decision.cards : [],
          // Exact cards cannot be rejected: the person takes one or renames.
          canReject: choose && decision.reason === 'similar',
          ...(shownDraft && { draft: shownDraft }),
        },
        { status: 409 }
      );
    };
    const search = { name: productName, userId: dbUser.id, locale };
    let first: Decision;
    try {
      first = await decideByName({ ...search, draft, confirmation });
    } catch (error) {
      // Rule 1: "the search failed" is never read as "nothing found".
      console.error('Error searching before a product creation:', textAiErrorCode(error));
      return NextResponse.json(
        { code: 'PRODUCT_SEARCH_FAILED', error: t('api.products.searchFailed') },
        { status: 503 }
      );
    }
    const confirmed =
      first.action === 'create' || (first.action === 'analyze' && first.confirmed === true);
    if (!confirmed) return answer(first, draft);

    if (dbUser.role !== 'ADMIN' && dbUser.createdProductsCount >= PRODUCT_CREATION_LIMIT) {
      throw new ProductCreationLimitError('Product creation limit reached');
    }

    // Searches once more under the lock: the AI names may match a card, and another request may
    // have created the same product since the first search.
    const create = async (confirmedDraft: ProductDraft) => {
      const outcome = await prisma.$transaction(async (tx) => {
        await lockProductCreation(tx, dbUser);
        const decision = await decideByName({
          ...search,
          draft: confirmedDraft,
          confirmation: confirmation && { ...confirmation, draft: confirmedDraft },
          db: tx,
        });
        if (decision.action !== 'create') return { decision };
        return { product: await createProductFromDraft(tx, dbUser, confirmedDraft) };
      });
      if (!outcome.product) return answer(outcome.decision, confirmedDraft);
      return NextResponse.json({
        product: outcome.product,
        emojiOffer: await offerPendingEmoji(dbUser.id, [outcome.product.id]),
        message: t('api.products.created'),
      });
    };

    if (draft) {
      const draftCategory = await prisma.category.findUnique({
        where: { id: draft.categoryId },
        select: { id: true },
      });
      if (!draftCategory) {
        return NextResponse.json({ error: t('api.products.invalidCategoryId') }, { status: 400 });
      }
      return await create(draft);
    }

    const userLimit = await checkRateLimit({
      key: `ai:smart-create:${session.user.id}`,
      limit: 20,
      windowMs: 60 * 60 * 1000,
    });
    if (!userLimit.allowed) {
      return rateLimitResponse(userLimit.resetAt, locale);
    }

    // Check for API key
    const apiKey = process.env.GOOGLE_GENAI_API_KEY || process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: t('api.products.aiNotConfigured') }, { status: 500 });
    }

    // Fetch existing categories
    const categories = await prisma.category.findMany({
      select: { id: true, name: true, nameEn: true, order: true },
      orderBy: { order: 'asc' },
    });

    if (categories.length === 0) {
      return NextResponse.json({ error: t('api.products.noCategories') }, { status: 400 });
    }

    const analysis = await runTextAiCall(
      dbUser,
      locale,
      () => analyzeSmartProduct({ apiKey, productName, categoryId, categories }),
      { maxPromptTokens: estimateSmartProductPromptTokens({ productName, categoryId, categories }) }
    );
    if (analysis instanceof Response) return analysis;
    const { result: aiResult } = analysis;

    // Find the category
    const category = categories.find(
      (c) =>
        c.nameEn === aiResult.categoryName ||
        c.name === aiResult.categoryName ||
        c.id === categoryId
    );

    if (!category) {
      const nameRu = readDraftName(aiResult.nameRu);
      const nameEn = readDraftName(aiResult.nameEn);
      if (!nameRu || !nameEn) throw new Error('Unusable smart product names');
      const partialDraft: ProposedProductDraft = {
        nameRu,
        nameEn,
        ...(typedSpanish && { nameEs: typedSpanish }),
      };
      // Still check existing cards against the AI's names without inventing a categoryId.
      let matches;
      try {
        matches = await searchManyProducts({
          terms: [productName, nameRu, nameEn],
          userId: dbUser.id,
          locale,
        });
      } catch (error) {
        console.error('Error searching after smart product analysis:', textAiErrorCode(error));
        return NextResponse.json(
          { code: 'PRODUCT_SEARCH_FAILED', error: t('api.products.searchFailed') },
          { status: 503 }
        );
      }
      const [cards, draftRu, draftEn] = matches;
      const existingDecision = decide({
        name: productName,
        cards,
        draftCards: [draftRu, draftEn],
        confirmation,
      });
      if (existingDecision.action === 'use' || existingDecision.action === 'choose') {
        return answer(existingDecision, partialDraft);
      }
      return answer({ action: 'confirm' }, partialDraft);
    }

    const aiNames = readDraft({ ...aiResult, categoryId: category.id });
    if (!aiNames) throw new Error('Unusable smart product names');
    const aiDraft = { ...aiNames, ...(typedSpanish && { nameEs: typedSpanish }) };
    // Never create from a request without a draft: return matching cards or ask to confirm the draft.
    const afterAi = await decideByName({
      ...search,
      draft: aiDraft,
      confirmation: confirmation && { ...confirmation, draft: aiDraft },
    });
    if (afterAi.action === 'use' || afterAi.action === 'choose') {
      return answer(afterAi, aiDraft);
    }
    return answer({ action: 'confirm' }, aiDraft);
  } catch (error) {
    if (error instanceof AiInputTooLargeError) {
      return NextResponse.json({ error: t('api.products.payloadTooLarge') }, { status: 413 });
    }
    if (error instanceof ProductCreationLimitError) {
      return NextResponse.json(
        { error: t('api.products.creationLimitReached', { limit: PRODUCT_CREATION_LIMIT }) },
        { status: 403 }
      );
    }
    console.error('Error in smart product creation:', textAiErrorLog(error));
    return NextResponse.json({ error: t('api.products.createFailed') }, { status: 500 });
  }
}
