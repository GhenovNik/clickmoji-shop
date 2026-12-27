import { createHash } from 'node:crypto';
import { AI_INPUT_LIMITS, CATEGORY_ID_PATTERN } from '@/lib/ai-input-validation';
import { PHOTO_BODY_MAX_BYTES } from '@/lib/avatar-photo-format';
import { readBodyWithinLimit } from '@/lib/bounded-body';
import { readDraftName } from '@/lib/services/product-creation';

/** One press of «Create», and the same body again when its outcome is asked for. */
export type PersonalEmojiPress = {
  callId: string;
  /** The lowercase hexadecimal SHA-256 of everything that was sent, the id included. */
  digest: string;
  categoryId: string;
  /** The own product whose picture this press is for (AGE-2090); absent for a new product. */
  productId?: string;
} & ({ form: 'text'; name: string } | { form: 'photo'; hint: string; photo: Buffer });

// Lower case only: an id has one writing, for the digest and for the row.
const PRESS_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const FIELDS = {
  text: ['id', 'form', 'categoryId', 'name', 'productId'],
  photo: ['id', 'form', 'categoryId', 'photo', 'hint', 'productId'],
} as const;

/**
 * Reads the form, at most 1 MB with the photo. A field that is missing, unknown or there twice makes it
 * `invalid`: the digest covers every field, so nothing may come beside them.
 */
export async function readPersonalEmojiPress(
  request: Request
): Promise<PersonalEmojiPress | 'too-large' | 'invalid' | 'invalid-name'> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^multipart\/form-data\s*;/i.test(contentType)) return 'invalid';
  const body = await readBodyWithinLimit(request, PHOTO_BODY_MAX_BYTES);
  if (!body) return 'too-large';

  let entries: [string, FormDataEntryValue][];
  try {
    // Parsed from the bytes that were counted, and only in memory.
    const parsed = new Response(new Uint8Array(body), { headers: { 'content-type': contentType } });
    entries = [...(await parsed.formData()).entries()];
  } catch {
    return 'invalid';
  }
  const fields = new Map(entries);
  const text = (name: string) => {
    const value = fields.get(name);
    return typeof value === 'string' ? value : undefined;
  };
  const form = text('form');
  if (form !== 'text' && form !== 'photo') return 'invalid';
  const known: readonly string[] = FIELDS[form];
  if (fields.size !== entries.length || [...fields.keys()].some((name) => !known.includes(name))) {
    return 'invalid';
  }
  const callId = text('id');
  const categoryId = text('categoryId');
  if (!callId || !PRESS_ID.test(callId)) return 'invalid';
  if (!categoryId || !CATEGORY_ID_PATTERN.test(categoryId)) return 'invalid';
  const productId = text('productId');
  if (fields.has('productId') && !(productId && CATEGORY_ID_PATTERN.test(productId))) {
    return 'invalid';
  }

  // A list as JSON keeps the ends of its values apart, so two different requests never look the same.
  // The id is in it, so the digests of two presses say nothing about each other (FR-12).
  const digestOf = (words: string | null, photo: Buffer | null) =>
    createHash('sha256')
      .update(
        JSON.stringify([
          callId,
          form,
          categoryId,
          words,
          photo && createHash('sha256').update(photo).digest('hex'),
          // Last and only when sent: without it the digest is what it was, byte for byte.
          ...(productId === undefined ? [] : [productId]),
        ])
      )
      .digest('hex');

  if (form === 'text') {
    const sent = text('name');
    const name = readDraftName(sent);
    if (sent === undefined || !name) return 'invalid-name';
    return { form, callId, categoryId, productId, name, digest: digestOf(sent, null) };
  }
  const file = fields.get('photo');
  if (!file || typeof file === 'string') return 'invalid';
  if (fields.has('hint') && text('hint') === undefined) return 'invalid';
  const sent = text('hint') ?? null;
  const hint = (sent ?? '').replace(/\s+/g, ' ').trim();
  if (hint.length > AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH) return 'invalid-name';
  const photo = Buffer.from(await file.arrayBuffer());
  return { form, callId, categoryId, productId, hint, photo, digest: digestOf(sent, photo) };
}
