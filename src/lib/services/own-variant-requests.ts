import { NextResponse } from 'next/server';
import {
  AI_INPUT_LIMITS,
  AiInputTooLargeError,
  CATEGORY_ID_PATTERN,
  readBoundedJsonBody,
} from '@/lib/ai-input-validation';
import { requireUser } from '@/lib/auth-guards';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import { isStorableText } from '@/lib/family/text';
import { logFailure } from '@/lib/log-failure';
import { ownVariantsEnabled } from '@/lib/own-variants-switch';
import { readConfirmation, readDraftName } from '@/lib/services/product-creation';
import {
  decideVariant,
  deleteOwnVariant,
  isLockRefusal,
  saveVariant,
  VariantSearchError,
} from '@/lib/services/own-variants';

// The answers of POST, PATCH and DELETE of an own variant (AGE-1980).

const SAVES_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;

type Ids = { productId: string; variantId?: string };

const translatorOf = (request: Request) => getServerTranslator(getRequestLocale(request));

/** The answer of an id that does not exist; every other reason to refuse an id looks the same. */
const notFound = (request: Request) =>
  NextResponse.json(
    { error: translatorOf(request)('api.errors.productNotFound') },
    { status: 404 }
  );

const areIds = (...ids: (string | undefined)[]) =>
  ids.every((id) => id === undefined || CATEGORY_ID_PATTERN.test(id));

function failure(request: Request, error: unknown, what: 'saveFailed' | 'deleteFailed') {
  const t = translatorOf(request);
  if (error instanceof AiInputTooLargeError) {
    return NextResponse.json({ error: t('api.products.payloadTooLarge') }, { status: 413 });
  }
  if (isLockRefusal(error)) {
    return NextResponse.json(
      { code: 'variant_busy', error: t('api.ownVariants.busy') },
      { status: 503 }
    );
  }
  // The error of a query can quote the name; only its class and code are written down.
  const search = error instanceof VariantSearchError;
  logFailure(`Own variant: ${search ? 'search' : what}`, search ? error.cause : error);
  return search
    ? NextResponse.json(
        { code: 'PRODUCT_SEARCH_FAILED', error: t('api.products.searchFailed') },
        { status: 503 }
      )
    : NextResponse.json({ error: t(`api.ownVariants.${what}`) }, { status: 500 });
}

/** Creates a variant, or renames one when the path names it. */
export async function answerVariantSave(request: Request, params: Promise<Ids>): Promise<Response> {
  if (!ownVariantsEnabled()) return notFound(request);
  const locale = getRequestLocale(request);
  const t = getServerTranslator(locale);
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { user } = guard.session;
    const { productId, variantId } = await params;
    // A guest has no variant to rename, so a rename is refused as an unknown id below.
    if (user.isGuest && !variantId) {
      return NextResponse.json({ error: t('api.aiQuota.guestDisabled') }, { status: 403 });
    }

    const parsed = await readBoundedJsonBody({
      request,
      maxBytes: AI_INPUT_LIMITS.SMART_CREATE_BODY_MAX_BYTES,
      locale,
      namespace: 'products',
    });
    if (!parsed.ok) return parsed.response;
    const typed = parsed.body.name;
    const name =
      typeof typed === 'string' && isStorableText(typed)
        ? readDraftName(typed.normalize('NFC'))
        : null;
    if (!name) {
      const max = AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH;
      const tooLong = typeof typed === 'string' && typed.trim().length > max;
      const error = tooLong
        ? t('api.products.nameTooLong', { max })
        : t('api.products.nameRequired');
      return NextResponse.json({ error }, { status: 400 });
    }
    if (!areIds(productId, variantId)) return notFound(request);

    const save = {
      userId: user.id,
      productId,
      variantId,
      name,
      confirmation: readConfirmation(parsed.body.confirmation),
      locale,
    };
    let outcome: Awaited<ReturnType<typeof decideVariant | typeof saveVariant>> =
      await decideVariant(save);
    if (outcome.status === 'free') {
      const limit = await checkRateLimit({
        key: `own-variant:save:${user.id}`,
        limit: SAVES_PER_HOUR,
        windowMs: HOUR_MS,
      });
      if (!limit.allowed) return rateLimitResponse(limit.resetAt, locale);
      outcome = await saveVariant(save);
    }
    switch (outcome.status) {
      case 'saved':
        return NextResponse.json({ variant: outcome.variant });
      case 'choice':
        return NextResponse.json(
          {
            code: 'PRODUCT_CHOICE_REQUIRED',
            error: t('api.products.choiceRequired'),
            cards: outcome.cards,
            canReject: outcome.canReject,
          },
          { status: 409 }
        );
      default:
        return notFound(request);
    }
  } catch (error) {
    return failure(request, error, 'saveFailed');
  }
}

/** Works while the switch is off too: a person can always remove what is their own. */
export async function answerVariantDelete(
  request: Request,
  params: Promise<Required<Ids>>
): Promise<Response> {
  try {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const { productId, variantId } = await params;
    const deleted =
      areIds(productId, variantId) &&
      (await deleteOwnVariant({ userId: guard.session.user.id, productId, variantId }));
    return deleted ? NextResponse.json({ success: true }) : notFound(request);
  } catch (error) {
    return failure(request, error, 'deleteFailed');
  }
}
