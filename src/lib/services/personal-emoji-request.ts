import { readGoogleAiAccess } from '@/lib/services/google-ai-access';
import { NextResponse } from 'next/server';
import type { Locale } from '@/i18n/config';
import type { Messages } from '@/i18n/messages';
import {
  AI_INPUT_LIMITS,
  CATEGORY_ID_PATTERN,
  readBoundedJsonBody,
} from '@/lib/ai-input-validation';
import { MonthlyBudgetAccountingError } from '@/lib/ai-budget';
import { resolvePersonalImagePricing } from '@/lib/ai-pricing';
import { aiUnavailableResponse, usedUpText } from '@/lib/ai-refusal';
import { requireUser } from '@/lib/auth-guards';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import { PHOTO_ISSUE_STATUS, type PhotoIssue } from '@/lib/avatar-photo-format';
import { photoForModel } from '@/lib/avatar-photo-image';
import { guestRefusal } from '@/lib/guest-refusal';
import { type PersonalDraft, personalAllowance } from '@/lib/image-ai-account';
import { runImageAiCall } from '@/lib/image-ai-call';
import { logFailure } from '@/lib/log-failure';
import {
  forgetExpiredDrafts,
  outcomeOfPress,
  type PressOutcome,
  readDraft,
  savePersonalPicture,
} from '@/lib/personal-emoji';
import { type PersonalEmojiPress, readPersonalEmojiPress } from '@/lib/personal-emoji-request';
import { personalPicturesEnabled } from '@/lib/personal-emoji-switch';
import { personalPicturePath } from '@/lib/personal-picture-path';
import { prisma } from '@/lib/prisma';
import type { ProductCard } from '@/lib/product-card';
import { generateEmojiImage } from '@/lib/services/emoji-assets';
import { ownProductWhere } from '@/lib/services/own-products';
import {
  EmojiImageGenerationError,
  EmojiProviderUnavailableError,
  summarizeEmojiGenerationFailure,
} from '@/lib/services/emoji-errors';
import { personalDraftImage } from '@/lib/services/personal-emoji-image';
import { decideByName, readConfirmation, readDraftName } from '@/lib/services/product-creation';

// The answers of the routes of personal pictures (AGE-2098). The order of the checks of a press is
// FR-12: each one stands before the more expensive one after it, and money is the last.

type Text = keyof Messages['api']['personalEmoji'];
type User = { id: string; role: string | null | undefined; isGuest?: boolean };

const HEADERS = { 'Cache-Control': 'private, no-store' };

function answers(locale: Locale) {
  const t = getServerTranslator(locale);
  const text = (key: Text) =>
    t(`api.personalEmoji.${key}`, { max: AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH });
  const refuse = (status: number, code: string, error: string, more?: object) =>
    NextResponse.json({ code, error, ...more }, { status, headers: HEADERS });
  return {
    text,
    refuse,
    off: () => refuse(404, 'personal_pictures_off', text('off')),
    /** One answer for an id of another account, of another request and, when asked, of no call at all. */
    invalidPress: () => refuse(409, 'personal_press_invalid', text('pressInvalid')),
    noCategory: () => refuse(400, 'personal_category_invalid', t('api.products.invalidCategoryId')),
    /** One answer for every id that is not an own product of the person, whatever the reason. */
    productGone: () => refuse(404, 'personal_product_gone', text('productGone')),
    photo: (issue: PhotoIssue) =>
      refuse(PHOTO_ISSUE_STATUS[issue], issue, t(`account.avatar.photoIssue.${issue}`)),
    exactCard: (cards: ProductCard[]) =>
      refuse(409, 'personal_exact_card', text('exactCard'), { cards, canReject: false }),
    similarCards: (cards: ProductCard[]) =>
      refuse(409, 'PRODUCT_CHOICE_REQUIRED', t('api.products.choiceRequired'), {
        cards,
        canReject: true,
      }),
    searchFailed: () => refuse(503, 'PRODUCT_SEARCH_FAILED', t('api.products.searchFailed')),
    requestFailed: () => refuse(500, 'personal_request_failed', text('requestFailed')),
    failed: (counted: boolean, key: Text = 'failed') =>
      counted ? `${text(key)} ${text('counted')}` : text(key),
  };
}
type Answers = ReturnType<typeof answers>;

/** The person of the session, or the refusal. A guest has no personal pictures. */
async function personOf(request: Request): Promise<User | Response> {
  const guard = await requireUser();
  if (guard instanceof Response) return guard;
  return (await guestRefusal(guard.session, request)) ?? guard.session.user;
}

/** Any failure that no answer below expects. Its text can quote a row, so only its kind is logged. */
async function safely(
  request: Request,
  otherwise: 'requestFailed' | 'saveFailed',
  work: (locale: Locale, say: Answers) => Promise<Response>
): Promise<Response> {
  const locale = getRequestLocale(request);
  const say = answers(locale);
  try {
    return await work(locale, say);
  } catch (error) {
    logFailure('Personal picture request failed:', error);
    return otherwise === 'saveFailed'
      ? say.refuse(500, 'personal_save_failed', say.text('saveFailed'))
      : say.requestFailed();
  }
}

/** What the window shows before a press: whether it may be offered, the draft, and what is left. */
export const answerState = (request: Request) =>
  safely(request, 'requestFailed', async (locale) => {
    const user = await personOf(request);
    if (user instanceof Response) return user;
    await forgetExpiredDrafts();
    const draft = await readDraft(user.id);
    const allowance = personalPicturesEnabled(user.role)
      ? await personalAllowance(user, resolvePersonalImagePricing().ceilingMicroUsd)
      : null;
    const usedUp = allowance?.usedUp;
    return NextResponse.json(
      {
        enabled: allowance !== null,
        draft,
        attempts: allowance?.attempts ?? null,
        usedUp: usedUp
          ? {
              code: usedUp.reason,
              message: usedUpText(locale, usedUp.reason, usedUp.resetAt),
              until: new Date(usedUp.resetAt).toISOString(),
            }
          : null,
      },
      { headers: HEADERS }
    );
  });

function outcomeAnswer(outcome: PressOutcome, say: Answers): Response {
  const json = (body: object, status = 200) =>
    NextResponse.json({ outcome: outcome.outcome, ...body }, { status, headers: HEADERS });
  if (outcome.outcome === 'running') return json({ message: say.text('running') }, 202);
  if (outcome.outcome === 'failed') {
    return json({ counted: outcome.counted, message: say.failed(outcome.counted) });
  }
  const { picture } = outcome;
  switch (picture.state) {
    case 'draft':
      return json({ picture });
    case 'saved':
      return json({
        picture: { ...picture, imageUrl: personalPicturePath(picture.token) },
        message: say.text('alreadySaved'),
      });
    case 'replaced':
      return json({ picture, message: say.text('draftReplaced') });
    case 'expired':
      return json({ picture, message: say.text('draftExpired') });
    case 'gone':
      return json({ picture, message: say.text('savedGone') });
  }
}

async function readPress(request: Request, say: Answers): Promise<PersonalEmojiPress | Response> {
  const press = await readPersonalEmojiPress(request);
  switch (press) {
    case 'too-large':
      return say.photo('PHOTO_TOO_LARGE');
    case 'invalid':
      return say.refuse(400, 'personal_request_invalid', say.text('invalidRequest'));
    case 'invalid-name':
      return say.refuse(400, 'personal_name_invalid', say.text('invalidName'));
    default:
      return press;
  }
}

/**
 * The outcome of a press whose answer was lost. It gets the same body and nothing here can start a
 * call, so a lost connection never pays again. The switch is not asked: the picture is there.
 */
export const answerOutcome = (request: Request) =>
  safely(request, 'requestFailed', async (_locale, say) => {
    const user = await personOf(request);
    if (user instanceof Response) return user;
    const press = await readPress(request, say);
    if (press instanceof Response) return press;
    const outcome = await outcomeOfPress(user.id, press.callId, press.digest);
    if (typeof outcome === 'string') return say.invalidPress();
    await forgetExpiredDrafts();
    return outcomeAnswer(outcome, say);
  });

/**
 * Everything between the id of a press and the money, in the order of FR-12: the refusal, or what the
 * call needs. Its caller asks for the id again after every end of this function.
 */
async function preparePress(
  press: PersonalEmojiPress,
  userId: string,
  locale: Locale,
  say: Answers
): Promise<Response | { referenceJpeg?: string }> {
  await forgetExpiredDrafts();

  let referenceJpeg: string | undefined;
  if (press.form === 'photo') {
    const photo = await photoForModel(press.photo);
    if ('issue' in photo) return say.photo(photo.issue);
    referenceJpeg = photo.jpeg.toString('base64');
  }
  if (!(await prisma.category.count({ where: { id: press.categoryId } }))) {
    return say.noCategory();
  }
  // Before the limit, the key and the money (AGE-2090, FR-17).
  if (
    press.productId !== undefined &&
    !(await prisma.product.count({ where: { id: press.productId, ...ownProductWhere(userId) } }))
  ) {
    return say.productGone();
  }
  const limit = await checkRateLimit({
    key: `ai:personal-emoji:${userId}`,
    limit: 20,
    windowMs: 60 * 60 * 1000,
  });
  if (!limit.allowed) return rateLimitResponse(limit.resetAt, locale);
  if (!readGoogleAiAccess('image')) {
    return say.refuse(503, 'personal_google_unavailable', say.text('googleUnavailable'));
  }
  // A new picture of an own product creates no second product, so no card stands in its way;
  // saving the draft as a new product searches by itself.
  if (press.form === 'text' && press.productId === undefined) {
    const cards = await exactCards(press.name, userId, locale);
    if (!cards) return say.searchFailed();
    if (cards.length > 0) return say.exactCard(cards);
  }
  return { referenceJpeg };
}

/**
 * One press of «Create», by a name or by a photo.
 *
 * The first press with this id may be accepted at any moment after the first question about it. So
 * whatever ends this one before a call of its own, a refusal or an error, the outcome of the id comes
 * first (FR-12). Each answer about the id is either given to the person or not asked for. When it cannot
 * be read, `safely` answers 500: any refusal would say that nobody has the id, and a new one may pay.
 */
export const answerPress = (request: Request) =>
  safely(request, 'requestFailed', async (locale, say) => {
    const guard = await requireUser();
    if (guard instanceof Response) return guard;
    const user: User = guard.session.user;
    // Before the body: while it is off there is no such route, for a guest neither.
    if (!personalPicturesEnabled(user.role)) return say.off();
    const guest = await guestRefusal(guard.session, request);
    if (guest) return guest;

    const press = await readPress(request, say);
    if (press instanceof Response) return press;

    const known = async () => {
      const outcome = await outcomeOfPress(user.id, press.callId, press.digest);
      if (outcome === 'unknown') return null;
      return outcome === 'refused' ? say.invalidPress() : outcomeAnswer(outcome, say);
    };
    const before = await known();
    if (before) return before;

    let prepared: Awaited<ReturnType<typeof preparePress>>;
    try {
      prepared = await preparePress(press, user.id, locale, say);
    } catch (error) {
      logFailure('Personal picture request failed:', error);
      return (await known()) ?? say.requestFailed();
    }
    if (prepared instanceof Response) return (await known()) ?? prepared;
    const { referenceJpeg } = prepared;

    let refused: Response | undefined;
    let taken = false;
    try {
      const words = press.form === 'text' ? press.name : press.hint;
      const made = await runImageAiCall(
        user,
        locale,
        () => generateEmojiImage({ productName: words, personal: true, locale, referenceJpeg }),
        {
          personal: {
            callId: press.callId,
            requestDigest: press.digest,
            draft: async ({ imageBuffer }): Promise<PersonalDraft> => ({
              // The hint of a photo is not the name of the product, and it is not kept.
              name: press.form === 'text' ? press.name : '',
              source: press.form,
              bytes: await personalDraftImage(imageBuffer),
            }),
          },
          beforeOperation: async () => {
            taken = true;
          },
        }
      );
      if (made instanceof Response) refused = made;
    } catch (error) {
      if (!taken) {
        logFailure('Personal picture failed before its call:', error);
        return (await known()) ?? failureAnswer(error, locale, say);
      }
      console.error('Personal picture failed:', summarizeEmojiGenerationFailure(error));
      return failureAnswer(error, locale, say, async () => {
        const own = await outcomeOfPress(user.id, press.callId, press.digest).catch(() => null);
        return typeof own === 'object' && own?.outcome === 'failed' ? own.counted : undefined;
      });
    }
    if (refused) refused = await withCode(refused);
    if (refused && taken) return refused;
    // Without a call of its own, this press may be the second one with its id: then the first counts.
    return (await known()) ?? refused ?? say.invalidPress();
  });

const CODE_OF_STATUS: Record<number, string> = {
  403: 'ai_off',
  429: 'ai_day_used_up',
  503: 'ai_unavailable',
};

/** The door names only some refusals, and its answers belong to the present routes too. */
async function withCode(refusal: Response): Promise<Response> {
  const body: { code?: string } = await refusal.json();
  const { status, headers } = refusal;
  const retryAfter = headers.get('retry-after');
  return NextResponse.json(
    { code: CODE_OF_STATUS[status], ...body },
    { status, headers: { ...HEADERS, ...(retryAfter && { 'Retry-After': retryAfter }) } }
  );
}

/** The cards that have exactly this name, or null when the search failed. */
async function exactCards(name: string, userId: string, locale: Locale) {
  try {
    const decision = await decideByName({ name, locale, userId });
    if (decision.action === 'use') return [decision.card];
    return decision.action === 'choose' && decision.reason === 'exact' ? decision.cards : [];
  } catch (error) {
    // «The search failed» is never read as «nothing found».
    logFailure('Error searching before a personal picture:', error);
    return null;
  }
}

/**
 * Why there is no picture. Only a press that made its own call has an attempt that may be counted:
 * `readCounted` asks for it, and the text says «counted» only when the attempt says so.
 */
async function failureAnswer(
  error: unknown,
  locale: Locale,
  say: Answers,
  readCounted?: () => Promise<boolean | undefined>
): Promise<Response> {
  if (error instanceof MonthlyBudgetAccountingError) {
    return withCode(aiUnavailableResponse(locale));
  }
  const counted = await readCounted?.();
  const refuse = (status: number, code: string, key: Text) =>
    say.refuse(status, code, say.failed(counted === true, key), {
      ...(counted !== undefined && { counted }),
    });

  const kind = error instanceof EmojiImageGenerationError ? error.kind : undefined;
  if (kind === 'blocked' || kind === 'blocked-prompt') {
    return refuse(422, 'personal_refused_by_rules', 'refusedByRules');
  }
  const withoutAnswer =
    error instanceof EmojiProviderUnavailableError ||
    kind === undefined ||
    kind === 'timeout' ||
    kind === 'late' ||
    kind === 'configuration';
  return withoutAnswer
    ? refuse(503, 'personal_google_unavailable', 'googleUnavailable')
    : refuse(502, 'personal_no_picture', 'noPicture');
}

const SAVE_BODY_MAX_BYTES = 8_192;

/** «Save»: the private product of the draft that the token names. The switch is not asked. */
export const answerSave = (request: Request) =>
  safely(request, 'saveFailed', async (locale, say) => {
    const user = await personOf(request);
    if (user instanceof Response) return user;
    const read = await readBoundedJsonBody({
      request,
      maxBytes: SAVE_BODY_MAX_BYTES,
      locale,
      namespace: 'products',
    });
    if (!read.ok) return read.response;
    const { token, name: sent, categoryId, confirmation } = read.body;
    const name = readDraftName(sent);
    if (!name) return say.refuse(400, 'personal_name_invalid', say.text('invalidName'));
    if (typeof categoryId !== 'string' || !CATEGORY_ID_PATTERN.test(categoryId)) {
      return say.noCategory();
    }
    if (typeof token !== 'string') return say.invalidPress();

    const result = await savePersonalPicture({
      userId: user.id,
      token,
      name,
      categoryId,
      confirmation: readConfirmation(confirmation),
      locale,
    });
    await forgetExpiredDrafts();
    switch (result.status) {
      case 'saved':
      case 'already_saved': {
        const alreadySaved = result.status === 'already_saved';
        return NextResponse.json(
          {
            product: result.product,
            alreadySaved,
            message: say.text(alreadySaved ? 'alreadySaved' : 'saved'),
          },
          { headers: HEADERS }
        );
      }
      case 'choice':
        return result.reason === 'exact'
          ? say.exactCard(result.cards)
          : say.similarCards(result.cards);
      case 'no_category':
        return say.noCategory();
      case 'expired':
        return say.refuse(409, 'personal_draft_expired', say.text('draftExpired'));
      case 'replaced':
        return say.refuse(409, 'personal_draft_replaced', say.text('draftReplaced'));
      case 'gone':
        return say.refuse(409, 'personal_saved_gone', say.text('savedGone'));
      // A token of another person is as unknown as one that nobody has.
      case 'unknown':
      case 'no_account':
        return say.invalidPress();
    }
  });
