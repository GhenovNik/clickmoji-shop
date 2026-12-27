import type { AiUsedUpCode } from '@/lib/ai-refusal';
import { personalPicturePath } from '@/lib/personal-picture-path';
import type { ProductCard } from '@/lib/product-card';
import { isServerDate } from '@/lib/server-date';

// The browser's side of the routes of personal pictures (AGE-2098, docs/api.md). It sends and it reads
// answers; what to do with them is decided in src/store/personalPicture.ts. An answer that is not
// understood is never taken for a success or for a refusal: it is `lost`, and the outcome is asked for.

export type PictureDraft = {
  token: string;
  imageUrl: string;
  /** Empty after a photo: the person types it before saving. */
  name: string;
  source: 'text' | 'photo';
  expiresAt: string;
};

export type PictureInfo = {
  /** A new picture may be made now. A draft can be saved also when not. */
  enabled: boolean;
  draft: PictureDraft | null;
  attempts: { limit: number; left: number } | null;
  usedUp: { code: string; until: string } | null;
};

/**
 * Why something did not happen, as a code, so that the text follows the language of the screen. The
 * codes are the server's, and `rate_limited`, `signed_out`, `failed`,
 * `save_unconfirmed` of the screen, and the codes of a chosen file.
 */
export type Problem = {
  code: string;
  /** Said by the server: the attempt took one of the month. */
  counted?: boolean;
  /** When a used up month or share ends. */
  until?: string;
  cards?: ProductCard[];
  canReject?: boolean;
  /** The product of the press that was refused. */
  productId?: string;
};

export type PressData = {
  id: string;
  form: 'text' | 'photo';
  categoryId: string;
  name: string;
  hint: string;
  photo: Blob | null;
  /** The own product whose picture this press is for; part of its data as the name is (AGE-2090). */
  productId?: string;
};

export type PressAnswer =
  | { kind: 'stored'; state: 'draft'; draft: PictureDraft }
  | { kind: 'stored'; state: 'saved' | 'replaced' | 'expired' | 'gone' }
  | { kind: 'failed'; counted: boolean }
  | { kind: 'running' }
  | { kind: 'refused'; problem: Problem }
  | { kind: 'signed_out' }
  | { kind: 'lost' };

export type SaveAnswer =
  | {
      kind: 'saved';
      product: { id: string; name: string; nameEn?: string; nameEs?: string | null };
    }
  | { kind: 'refused'; problem: Problem }
  | { kind: 'signed_out' }
  | { kind: 'lost' };

/** The refusals the routes name. Any other code, and no code, is not understood. */
const REFUSALS = new Set([
  'personal_pictures_off',
  'personal_request_invalid',
  'personal_name_invalid',
  'personal_category_invalid',
  'PHOTO_TYPE',
  'PHOTO_ANIMATED',
  'PHOTO_TOO_LARGE',
  'PHOTO_DIMENSIONS',
  'PHOTO_UNREADABLE',
  'personal_exact_card',
  'PRODUCT_SEARCH_FAILED',
  'personal_google_unavailable',
  'ai_off',
  'ai_day_used_up',
  'ai_busy',
  'ai_month_used_up',
  'personal_share_used_up',
  'personal_attempts_used_up',
  'ai_unavailable',
  'personal_refused_by_rules',
  'personal_no_picture',
  'personal_product_gone',
]);

const SAVE_REFUSALS = new Set([
  'personal_name_invalid',
  'personal_category_invalid',
  'personal_exact_card',
  'PRODUCT_CHOICE_REQUIRED',
  'personal_draft_expired',
  'personal_draft_replaced',
  'personal_saved_gone',
  'personal_press_invalid',
  'personal_save_failed',
]);

type Body = Record<string, unknown>;

const isObject = (value: unknown): value is Body =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** 32 random bytes in base64url, as the server makes a token (src/lib/image-ai-account.ts). */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const USED_UP = new Set<unknown>([
  'ai_month_used_up',
  'personal_share_used_up',
  'personal_attempts_used_up',
] satisfies AiUsedUpCode[]);

const isCount = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;

/** The numbers of the month, only when they can be true: otherwise no number is said. */
function readAttempts(value: unknown): PictureInfo['attempts'] {
  if (!isObject(value)) return null;
  const { limit, left } = value;
  return isCount(limit) && isCount(left) && left <= limit ? { limit, left } : null;
}

/** `offline`: no answer came. `null`: an answer that is not one of ours. */
async function exchange(
  url: string,
  init?: RequestInit
): Promise<[number, Body] | 'offline' | null> {
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store', ...init });
  } catch {
    return 'offline';
  }
  try {
    const body: unknown = await response.json();
    return isObject(body) ? [response.status, body] : null;
  } catch {
    return null;
  }
}

/** 401, and the 403 of a guest: the session is not this person's account any more. */
const isSignedOut = (status: number, body: Body) =>
  status === 401 || (status === 403 && body.code === 'GUEST_ACCOUNT');

function readDraft(value: unknown): PictureDraft | null {
  if (!isObject(value)) return null;
  const { token, imageUrl, name, source, expiresAt } = value;
  // The picture of the address is shown and the token is put, so they have to be of one draft. The
  // time is not compared with the clock of the browser: the server says when a draft has expired.
  if (
    typeof token !== 'string' ||
    !TOKEN.test(token) ||
    imageUrl !== personalPicturePath(token) ||
    typeof name !== 'string' ||
    (source !== 'text' && source !== 'photo') ||
    typeof expiresAt !== 'string' ||
    !isServerDate(expiresAt)
  ) {
    return null;
  }
  return { token, imageUrl, name, source, expiresAt };
}

const isName = (value: unknown) =>
  value === undefined || value === null || typeof value === 'string';

/** What a list reads of a product, a variant or a category to name it. */
const isNamed = (value: unknown): value is Body =>
  isObject(value) && typeof value.name === 'string' && isName(value.nameEn) && isName(value.nameEs);

const hasId = (value: unknown): value is Body =>
  isNamed(value) && typeof value.id === 'string' && !!value.id;

const isCard = (card: unknown) =>
  hasId(card) &&
  isNamed(card.category) &&
  (card.imageUrl === null || typeof card.imageUrl === 'string') &&
  (card.matchedVariant === null || hasId(card.matchedVariant));

/**
 * The cards of a refusal, all or none: "save anyway" turns down the ones that are shown, so a part of
 * them must not stand for the whole.
 */
const readCards = ({ cards }: Body) =>
  Array.isArray(cards) && cards.every(isCard) ? (cards as ProductCard[]) : [];

/** `GET /api/personal-emoji`; `offline` when no answer came, null when it could not be read. */
export async function fetchInfo(): Promise<PictureInfo | 'signed_out' | 'offline' | null> {
  const answer = await exchange('/api/personal-emoji');
  if (answer === 'offline' || !answer) return answer;
  const [status, body] = answer;
  if (isSignedOut(status, body)) return 'signed_out';
  const draft = body.draft === null ? null : readDraft(body.draft);
  if (status !== 200 || typeof body.enabled !== 'boolean' || (body.draft !== null && !draft)) {
    return null;
  }
  const { attempts, usedUp } = body;
  return {
    enabled: body.enabled,
    draft,
    attempts: readAttempts(attempts),
    usedUp:
      isObject(usedUp) && USED_UP.has(usedUp.code) && typeof usedUp.until === 'string'
        ? { code: usedUp.code as AiUsedUpCode, until: usedUp.until }
        : null,
  };
}

/** The fields of one press. The same data makes the same body, so it gets the same digest. */
export function pressForm(data: PressData): FormData {
  const form = new FormData();
  form.set('id', data.id);
  form.set('form', data.form);
  form.set('categoryId', data.categoryId);
  if (data.productId !== undefined) form.set('productId', data.productId);
  if (data.form === 'text') {
    form.set('name', data.name);
  } else {
    // A name of our own: the name of the file of the person is not sent.
    form.set('photo', data.photo!, 'photo.jpg');
    form.set('hint', data.hint);
  }
  return form;
}

function readPress([status, body]: [number, Body], asked: boolean): PressAnswer {
  if (isSignedOut(status, body)) return { kind: 'signed_out' };
  if (status === 200 && body.outcome === 'stored' && isObject(body.picture)) {
    const { state } = body.picture;
    if (state === 'draft') {
      const draft = readDraft(body.picture.draft);
      return draft ? { kind: 'stored', state, draft } : { kind: 'lost' };
    }
    return state === 'saved' || state === 'replaced' || state === 'expired' || state === 'gone'
      ? { kind: 'stored', state }
      : { kind: 'lost' };
  }
  if (status === 200 && body.outcome === 'failed' && typeof body.counted === 'boolean') {
    return { kind: 'failed', counted: body.counted };
  }
  if (status === 202 && body.outcome === 'running') return { kind: 'running' };

  // A question is never refused for good: "no call has this id" is told exactly like a foreign one,
  // and the request of the press may still be on its way.
  if (asked) return { kind: 'lost' };
  // The hourly limit has a text only.
  if (status === 429 && body.code === undefined && typeof body.error === 'string') {
    return { kind: 'refused', problem: { code: 'rate_limited' } };
  }
  const { code } = body;
  if (status < 400 || typeof code !== 'string') return { kind: 'lost' };
  if (code !== 'personal_press_invalid' && !REFUSALS.has(code)) return { kind: 'lost' };
  return {
    kind: 'refused',
    problem: {
      code,
      ...(typeof body.counted === 'boolean' && { counted: body.counted }),
      ...(code === 'personal_exact_card' && { cards: readCards(body), canReject: false }),
    },
  };
}

/** One press of «Create». It may pay, once for one id. */
export async function sendPress(data: PressData): Promise<PressAnswer> {
  const answer = await exchange('/api/personal-emoji', { method: 'POST', body: pressForm(data) });
  return answer && answer !== 'offline' ? readPress(answer, false) : { kind: 'lost' };
}

/** What became of a press. It never starts a call. */
export async function askOutcome(data: PressData): Promise<PressAnswer> {
  const answer = await exchange('/api/personal-emoji/outcome', {
    method: 'POST',
    body: pressForm(data),
  });
  return answer && answer !== 'offline' ? readPress(answer, true) : { kind: 'lost' };
}

export async function sendSave(save: {
  token: string;
  name: string;
  categoryId: string;
  rejected?: string[];
}): Promise<SaveAnswer> {
  const { token, name, categoryId, rejected } = save;
  const answer = await exchange('/api/personal-emoji/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      name,
      categoryId,
      ...(rejected && { confirmation: { name, rejected } }),
    }),
  });
  if (!answer || answer === 'offline') return { kind: 'lost' };
  const [status, body] = answer;
  if (isSignedOut(status, body)) return { kind: 'signed_out' };
  const { product, code } = body;
  if (status === 200) {
    return hasId(product)
      ? { kind: 'saved', product: product as Extract<SaveAnswer, { kind: 'saved' }>['product'] }
      : { kind: 'lost' };
  }
  if (typeof code !== 'string' || !SAVE_REFUSALS.has(code)) return { kind: 'lost' };
  return {
    kind: 'refused',
    problem: {
      code,
      ...((code === 'personal_exact_card' || code === 'PRODUCT_CHOICE_REQUIRED') && {
        cards: readCards(body),
        canReject: code === 'PRODUCT_CHOICE_REQUIRED',
      }),
    },
  };
}
