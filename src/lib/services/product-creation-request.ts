import { readGoogleAiAccess } from '@/lib/services/google-ai-access';
import type { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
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
import { FamilyError } from '@/lib/family/errors';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { decide, type Decision, type ProductDraft } from '@/lib/product-choice';
import type { ProposedProductDraft } from '@/lib/smart-create';
import type { ProductScope } from '@/lib/product-visibility';
import { runTextAiCall } from '@/lib/text-ai-call';
import { textAiErrorCode, textAiErrorLog } from '@/lib/services/text-ai-errors';
import { analyzeSmartProduct } from '@/lib/services/ai-products';
import { offerPendingEmoji } from '@/lib/services/pending-emoji';
import {
  createProductFromDraft,
  decideByName,
  lockProductCreation,
  readConfirmation,
  readDraft,
  readDraftName,
  readSmartDraft,
  readSpanishName,
} from '@/lib/services/product-creation';
import { searchManyProducts } from '@/lib/services/product-search';

// The steps of smart-create, the same for a product of a person and for one of a family (AGE-2097):
// search, ask the AI, propose a draft, save only what a person confirmed.

type Creator = { id: string; role: string | null | undefined };
type CreatedProduct = Awaited<ReturnType<typeof createProductFromDraft>>;

/** Whose product is made. It says what the name is compared with and how the row is written. */
export type CreationTarget = {
  scope: ProductScope;
  /**
   * Throws when this person may not create here any more. Asked after each search, so that a person
   * who lost the access gets no card, and immediately before each paid request, after the quota and
   * the budget were reserved. A target that nobody can lose has none.
   */
  check?: () => Promise<void>;
  /**
   * Saves the confirmed draft in one transaction. `decideAgain` searches inside it, after the lock:
   * the AI names may match a card, and another request may have created the same product since.
   */
  save: (
    draft: ProductDraft,
    decideAgain: (tx: Prisma.TransactionClient) => Promise<Decision>
  ) => Promise<{ product: CreatedProduct } | { product?: undefined; decision: Decision }>;
  /** The last step before the answer: throws when the product is not to be shown to this person. */
  offerPicture: (productId: string) => Promise<PendingEmojiOffer>;
};

/** A private product of the person; a shared one when an administrator makes it. */
export const ownProduct = async (creator: Creator): Promise<CreationTarget> => ({
  scope: { userId: creator.id },
  save: (draft, decideAgain) =>
    prisma.$transaction(async (tx) => {
      await lockProductCreation(tx, creator);
      const decision = await decideAgain(tx);
      if (decision.action !== 'create') return { decision };
      return { product: await createProductFromDraft(tx, creator, draft) };
    }),
  offerPicture: (productId) => offerPendingEmoji(creator.id, [productId]),
});

/**
 * Answers one press of a create button. `targetOf` is asked before the body is read. A refusal of
 * the family (`FamilyError`) leaves this function as it is; it never becomes another target.
 */
export async function answerProductCreation(
  request: Request,
  user: { id: string; isGuest?: boolean },
  targetOf: (creator: Creator) => Promise<CreationTarget>
): Promise<Response> {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  try {
    const dbUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: { id: true, role: true, isGuest: true },
    });

    if (!dbUser) {
      return NextResponse.json({ error: t('api.products.userNotFound') }, { status: 404 });
    }

    if (dbUser.isGuest || user.isGuest) {
      return NextResponse.json({ error: t('api.aiQuota.guestDisabled') }, { status: 403 });
    }

    const target = await targetOf(dbUser);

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
    const search = { name: productName, ...target.scope, locale };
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
    await target.check?.();
    const confirmed =
      first.action === 'create' || (first.action === 'analyze' && first.confirmed === true);
    if (!confirmed) return answer(first, draft);

    const create = async (confirmedDraft: ProductDraft) => {
      const outcome = await target.save(confirmedDraft, (tx) =>
        decideByName({
          ...search,
          draft: confirmedDraft,
          confirmation: confirmation && { ...confirmation, draft: confirmedDraft },
          db: tx,
        })
      );
      if (!outcome.product) return answer(outcome.decision, confirmedDraft);
      return NextResponse.json({
        product: outcome.product,
        emojiOffer: await target.offerPicture(outcome.product.id),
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
      key: `ai:smart-create:${user.id}`,
      limit: 20,
      windowMs: 60 * 60 * 1000,
    });
    if (!userLimit.allowed) {
      return rateLimitResponse(userLimit.resetAt, locale);
    }

    // Check for API key
    const access = readGoogleAiAccess('text');
    if (!access) {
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
      () =>
        analyzeSmartProduct({
          apiKey: access.mode === 'api-key' ? access.apiKey : undefined,
          productName,
          categoryId,
          categories,
          beforeRetry: target.check,
        }),
      {
        maxPromptTokens: estimateSmartProductPromptTokens({ productName, categoryId, categories }),
        beforeOperation: target.check,
      }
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
          locale,
          ...target.scope,
        });
      } catch (error) {
        console.error('Error searching after smart product analysis:', textAiErrorCode(error));
        return NextResponse.json(
          { code: 'PRODUCT_SEARCH_FAILED', error: t('api.products.searchFailed') },
          { status: 503 }
        );
      }
      await target.check?.();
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
    await target.check?.();
    if (afterAi.action === 'use' || afterAi.action === 'choose') {
      return answer(afterAi, aiDraft);
    }
    return answer({ action: 'confirm' }, aiDraft);
  } catch (error) {
    if (error instanceof FamilyError) throw error;
    if (error instanceof AiInputTooLargeError) {
      return NextResponse.json({ error: t('api.products.payloadTooLarge') }, { status: 413 });
    }
    console.error('Error in smart product creation:', textAiErrorLog(error));
    return NextResponse.json({ error: t('api.products.createFailed') }, { status: 500 });
  }
}
