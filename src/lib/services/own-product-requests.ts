import { NextResponse } from 'next/server';
import {
  AI_INPUT_LIMITS,
  CATEGORY_ID_PATTERN,
  readBoundedJsonBody,
} from '@/lib/ai-input-validation';
import { apiText } from '@/lib/api-messages';
import { requireUser } from '@/lib/auth-guards';
import { getRequestLocale, getServerTranslator, rateLimitResponse } from '@/lib/auth-security';
import { isStorableText } from '@/lib/family/text';
import { guestRefusal } from '@/lib/guest-refusal';
import { logFailure } from '@/lib/log-failure';
import {
  accountExists,
  decideEdit,
  deleteOwnProduct,
  isKnownRollback,
  listOwnProducts,
  ProductSearchError,
  saveEdit,
  UnknownOutcomeError,
  type EditRequest,
} from '@/lib/services/own-products';
import { readConfirmation, readDraftName } from '@/lib/services/product-creation';

// The answers of GET /api/account/products and PATCH and DELETE of one product (AGE-2090). Every
// answer is private and not stored (INV-2). The order of the checks: sign-in (401), guest (403),
// body (400, 413), owner (404).

type Ids = { productId: string };
const PICTURE_REFUSALS = {
  expired: 'api.ownProducts.pictureExpired',
  replaced: 'api.ownProducts.pictureReplaced',
  gone: 'api.ownProducts.pictureGone',
} as const;
type Handled = (userId: string) => Promise<Response>;

async function answered(
  request: Request,
  what: 'loadFailed' | 'saveFailed' | 'deleteFailed',
  handle: Handled
): Promise<Response> {
  let response: Response;
  try {
    const guard = await requireUser();
    if (guard instanceof Response) {
      response = guard;
    } else {
      response =
        (await guestRefusal(guard.session, request)) ?? (await handle(guard.session.user.id));
    }
  } catch (error) {
    response = failure(request, error, what);
  }
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

const translatorOf = (request: Request) => getServerTranslator(getRequestLocale(request));

/** One answer for every id that is not a product of the person, whatever the reason. */
const notFound = (request: Request) =>
  NextResponse.json(
    { error: translatorOf(request)('api.errors.productNotFound') },
    { status: 404 }
  );

const unauthorized = async (request: Request) =>
  NextResponse.json({ error: await apiText(request, 'unauthorized') }, { status: 401 });

/** The answer for a product that the person does not have: 401 when the account is gone itself. */
const missing = async (request: Request, userId: string) =>
  (await accountExists(userId)) ? notFound(request) : unauthorized(request);

/**
 * A refusal with a code (or a status below 500) has written nothing. An answer without a code tells
 * the screen that nobody knows, and it reads the list again.
 */
function failure(
  request: Request,
  error: unknown,
  what: 'loadFailed' | 'saveFailed' | 'deleteFailed'
) {
  const t = translatorOf(request);
  if (isKnownRollback(error)) {
    return NextResponse.json(
      { code: 'PRODUCT_BUSY', error: t('api.ownProducts.busy') },
      { status: 503 }
    );
  }
  if (error instanceof ProductSearchError) {
    logFailure('Own product: search', error.cause);
    return NextResponse.json(
      { code: 'PRODUCT_SEARCH_FAILED', error: t('api.products.searchFailed') },
      { status: 503 }
    );
  }
  // The error of a query can quote the name; only its class and code are written down.
  logFailure(`Own product: ${what}`, error instanceof UnknownOutcomeError ? error.cause : error);
  return NextResponse.json({ error: t(`api.ownProducts.${what}`) }, { status: 500 });
}

export const answerOwnProducts = (request: Request) =>
  answered(request, 'loadFailed', async (userId) => {
    const products = await listOwnProducts(userId);
    return products ? NextResponse.json({ accountId: userId, products }) : unauthorized(request);
  });

/** The typed body of a PATCH, or the refusal of it. */
async function readEdit(
  request: Request
): Promise<Omit<EditRequest, 'userId' | 'productId'> | Response> {
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  const refuse = (error: string) => NextResponse.json({ error }, { status: 400 });
  const parsed = await readBoundedJsonBody({
    request,
    maxBytes: AI_INPUT_LIMITS.SMART_CREATE_BODY_MAX_BYTES,
    locale,
    namespace: 'products',
  });
  if (!parsed.ok) return parsed.response;
  const { updatedAt, name: typed, categoryId, removeImage, confirmation } = parsed.body;
  const { pictureToken } = parsed.body;

  const version = typeof updatedAt === 'string' ? new Date(updatedAt) : null;
  if (!version || Number.isNaN(version.getTime()) || version.toISOString() !== updatedAt) {
    return refuse(t('api.products.invalidRequest'));
  }
  if (pictureToken !== undefined) {
    // A picture is put alone: with any other change there would be two decisions in one answer.
    const others = [typed, categoryId, removeImage, confirmation];
    if (typeof pictureToken !== 'string' || others.some((value) => value !== undefined)) {
      return refuse(t('api.products.invalidRequest'));
    }
    return { updatedAt: version, pictureToken, locale };
  }
  if (typed === undefined && categoryId === undefined && removeImage === undefined) {
    return refuse(t('api.products.invalidRequest'));
  }
  if (removeImage !== undefined && removeImage !== true) {
    return refuse(t('api.products.invalidRequest'));
  }
  let name: string | undefined;
  if (typed !== undefined) {
    const read =
      typeof typed === 'string' && isStorableText(typed)
        ? readDraftName(typed.normalize('NFC'))
        : null;
    if (!read) {
      const max = AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH;
      const tooLong = typeof typed === 'string' && typed.trim().length > max;
      return refuse(
        tooLong ? t('api.products.nameTooLong', { max }) : t('api.products.nameRequired')
      );
    }
    name = read;
  }
  if (
    categoryId !== undefined &&
    (typeof categoryId !== 'string' || !CATEGORY_ID_PATTERN.test(categoryId))
  ) {
    return refuse(t('api.products.invalidCategoryId'));
  }
  return {
    updatedAt: version,
    name,
    categoryId,
    ...(removeImage && { removeImage }),
    confirmation: readConfirmation(confirmation),
    locale,
  };
}

export const answerOwnProductEdit = (request: Request, { productId }: Ids) =>
  answered(request, 'saveFailed', async (userId) => {
    const body = await readEdit(request);
    if (body instanceof Response) return body;
    if (!CATEGORY_ID_PATTERN.test(productId)) return notFound(request);
    const edit = { ...body, userId, productId };
    const t = translatorOf(request);

    const first = await decideEdit(edit);
    const outcome = first.status === 'write' ? await saveEdit(edit) : first;
    switch (outcome.status) {
      case 'same':
      case 'saved':
        return NextResponse.json({ accountId: userId, product: outcome.product });
      case 'changed':
        return NextResponse.json(
          {
            code: 'PRODUCT_CHANGED',
            error: t('api.ownProducts.changed'),
            accountId: userId,
            product: outcome.product,
          },
          { status: 409 }
        );
      case 'no-category':
        return NextResponse.json({ error: t('api.ownProducts.noCategory') }, { status: 400 });
      case 'choice':
        return NextResponse.json(
          {
            code: 'PRODUCT_CHOICE_REQUIRED',
            error: t('api.products.choiceRequired'),
            accountId: userId,
            productId,
            cards: outcome.cards,
            canReject: outcome.canReject,
          },
          { status: 409 }
        );
      case 'picture-unavailable':
        return NextResponse.json(
          {
            code: 'PICTURE_NOT_AVAILABLE',
            error: t(PICTURE_REFUSALS[outcome.reason]),
          },
          { status: 409 }
        );
      case 'limit':
        return rateLimitResponse(outcome.resetAt, edit.locale);
      case 'no-account':
        return unauthorized(request);
      default:
        return missing(request, userId);
    }
  });

export const answerOwnProductDelete = (request: Request, { productId }: Ids) =>
  answered(request, 'deleteFailed', async (userId) => {
    if (!CATEGORY_ID_PATTERN.test(productId)) return notFound(request);
    const outcome = await deleteOwnProduct({ userId, productId });
    if (outcome === 'deleted') {
      return NextResponse.json({ success: true, accountId: userId, productId });
    }
    return outcome === 'no-account' ? unauthorized(request) : missing(request, userId);
  });
