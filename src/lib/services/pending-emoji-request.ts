import { NextResponse } from 'next/server';
import { AI_INPUT_LIMITS, readBoundedJsonBody } from '@/lib/ai-input-validation';
import { estimateEmojiPromptTokens } from '@/lib/ai-pricing';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import { FamilyError } from '@/lib/family/errors';
import { currentPictureUrl } from '@/lib/http-url';
import { runImageAiCall } from '@/lib/image-ai-call';
import { prisma } from '@/lib/prisma';
import { GoogleAiLoginError, preparePendingGoogleImage } from './google-ai-access';
import { generateEmojiImage, uploadEmojiImage } from '@/lib/services/emoji-assets';
import { summarizeEmojiGenerationFailure } from '@/lib/services/emoji-errors';
import { recordEmojiLibraryItem } from '@/lib/services/emoji-library';
import {
  claimEmojiAttempt,
  findPendingEmojiProducts,
  pendingEmojiProviderAvailable,
  pendingEmojiWhere,
  readEmojiPreviews,
  readPendingEmojiScope,
  releaseUnusedEmojiAttempt,
  storeEmojiPreview,
} from '@/lib/services/pending-emoji';
import { canonicalStoredImageKey } from '@/lib/services/stored-image-references';

export function pendingEmojiFailure(
  request: Request,
  key: 'notFound' | 'unavailable' | 'attempted' | 'generateFailed' | 'saveFailed',
  status: number
) {
  const t = getServerTranslator(getRequestLocale(request));
  return NextResponse.json({ error: t(`api.pendingEmoji.${key}`) }, { status });
}

/** The product stopped waiting for a picture before its upload began. */
class PictureNotNeededError extends Error {}

type Painter = { id: string; role: string | null | undefined; isGuest?: boolean };

/** Whose products get a picture (AGE-2097): how they are found and written, and what is kept. */
export type PictureTarget = {
  /** The products of a scope; null when it is not a scope of this person here. */
  idsOf: (scope: unknown) => Promise<string[] | null>;
  /** The product while it still waits for a picture. */
  find: (productId: string) => Promise<{ name: string; nameEn: string } | undefined>;
  /**
   * Whether the product still waits for a picture; throws when this person may not go on. Asked after
   * every wait that a paid call, an upload or an answer with a picture follows. Absent when only the
   * write decides.
   */
  waits?: (productId: string) => Promise<boolean>;
  /** The conditional write; false when the product does not wait for a picture any more. */
  save: (productId: string, imageUrl: string) => Promise<boolean>;
  /** Only what everybody may see goes to the shared picture library. */
  inLibrary: boolean;
};

/** An administrator and the owner of a private product take the same steps. */
export const ownPictures = (user: Painter): PictureTarget => ({
  idsOf: (scope) => readPendingEmojiScope(scope, user.id),
  find: async (productId) => (await findPendingEmojiProducts(user.id, [productId]))[0],
  save: async (productId, imageUrl) => {
    const { count } = await prisma.product.updateMany({
      where: pendingEmojiWhere(user.id, [productId]),
      data: savedPicture(imageUrl),
    });
    return count > 0;
  },
  // Keep the picture even if the admin closes the page before saving. A private product does not
  // enter the shared library: its name belongs to its owner only.
  inLibrary: user.role === 'ADMIN',
});

export const savedPicture = (imageUrl: string) => ({
  imageUrl,
  imageTextLocale: null,
  isCustom: true,
  emojiPending: false,
});

/**
 * One step of a picture: `generate` makes it, `save` puts it on the product. A scope belongs to one
 * user and names only the products that user has just created. A refusal of the family
 * (`FamilyError`) leaves this function as it is.
 */
export async function changePendingEmoji(
  request: Request,
  user: Painter,
  action: 'generate' | 'save',
  target: PictureTarget
): Promise<Response> {
  const locale = getRequestLocale(request);
  if (user.isGuest) {
    return NextResponse.json(
      { error: getServerTranslator(locale)('api.aiQuota.guestDisabled') },
      { status: 403 }
    );
  }
  const body = await readBoundedJsonBody({
    request,
    maxBytes: AI_INPUT_LIMITS.EMOJI_GENERATE_BODY_MAX_BYTES,
    locale,
    namespace: 'errors',
  });
  if (!body.ok) return body.response;

  const { scope, productId, branded } = body.body;
  if (branded !== undefined && typeof branded !== 'boolean')
    return pendingEmojiFailure(request, 'notFound', 400);
  if (typeof productId !== 'string') return pendingEmojiFailure(request, 'notFound', 404);
  try {
    const ids = await target.idsOf(scope);
    if (!ids?.includes(productId)) return pendingEmojiFailure(request, 'notFound', 404);

    const product = await target.find(productId);
    if (!product) return pendingEmojiFailure(request, 'notFound', 404);
    const waits = async () => (await target.waits?.(productId)) ?? true;

    // Pre-deploy previews can survive in Redis for eight days.
    const previewUrl = (await readEmojiPreviews([productId]))[productId]?.imageUrl;
    const imageUrl = previewUrl && currentPictureUrl(previewUrl);
    if (!(await waits())) return pendingEmojiFailure(request, 'notFound', 404);
    if (action === 'save') {
      if (!imageUrl || !canonicalStoredImageKey(imageUrl))
        return pendingEmojiFailure(request, 'saveFailed', 409);
      // The conditional write also protects a picture saved after preview or in another tab.
      // The storage trigger checks the file in this same write.
      if (!(await target.save(productId, imageUrl)))
        return pendingEmojiFailure(request, 'notFound', 404);
      return NextResponse.json({ imageUrl });
    }

    if (imageUrl) return NextResponse.json({ imageUrl });
    if (!pendingEmojiProviderAvailable()) return pendingEmojiFailure(request, 'unavailable', 503);

    // The pending product's one dispatch is claimed only after Vertex login succeeds.
    const preflight = await preparePendingGoogleImage(request.signal);
    if (!(await claimEmojiAttempt(productId)))
      return pendingEmojiFailure(request, 'attempted', 409);

    const limit = await checkRateLimit({
      key: `ai:emoji-generate:${user.id}`,
      limit: 20,
      windowMs: 60 * 60 * 1000,
    });
    if (!limit.allowed) {
      await releaseUnusedEmojiAttempt(productId);
      return rateLimitResponse(limit.resetAt, locale);
    }

    const productName = product.name;
    // Nothing was painted when this refuses, so the attempt of the product is free again: here after
    // an error, below after an answer.
    const beforePainting = async () => {
      try {
        if (await waits()) return;
      } catch (error) {
        await releaseUnusedEmojiAttempt(productId).catch(() =>
          console.error('Pending emoji: an unused attempt was not released')
        );
        throw error;
      }
      return pendingEmojiFailure(request, 'notFound', 404);
    };
    const generated = await runImageAiCall(
      user,
      locale,
      () =>
        generateEmojiImage({
          productName,
          branded,
          provider: 'gemini',
          ...(preflight && { googleClient: preflight.client }),
        }),
      {
        provider: 'gemini',
        branded,
        maxPromptTokens: estimateEmojiPromptTokens(productName),
        beforeOperation: target.waits && beforePainting,
        ...(preflight && { providerLoginMs: preflight.loginMs }),
      }
    );
    if (generated instanceof Response) {
      await releaseUnusedEmojiAttempt(productId);
      return generated;
    }

    if (!(await waits())) return pendingEmojiFailure(request, 'notFound', 404);
    const preview = await uploadEmojiImage({
      imageBuffer: generated.imageBuffer,
      productName,
      // The picture is normalized between the question above and the upload.
      ...(target.waits && {
        beforeUpload: async () => {
          if (!(await waits())) throw new PictureNotNeededError();
        },
      }),
    });
    // An upload that has begun is not undone: its file waits for the reference guards of the storage.
    if (!(await waits())) return pendingEmojiFailure(request, 'notFound', 404);
    if (target.inLibrary) {
      await recordEmojiLibraryItem({
        ...preview,
        name: productName,
        nameEn: product.nameEn,
        source: 'generated',
      });
    }
    await storeEmojiPreview(productId, preview.imageUrl);
    if (!(await waits())) return pendingEmojiFailure(request, 'notFound', 404);
    return NextResponse.json({ imageUrl: preview.imageUrl });
  } catch (error) {
    if (error instanceof GoogleAiLoginError)
      return pendingEmojiFailure(request, 'unavailable', 503);
    if (error instanceof FamilyError) throw error;
    if (error instanceof PictureNotNeededError)
      return pendingEmojiFailure(request, 'notFound', 404);
    console.error('Pending emoji operation failed:', summarizeEmojiGenerationFailure(error));
    return action === 'save'
      ? pendingEmojiFailure(request, 'saveFailed', 500)
      : pendingEmojiFailure(request, 'generateFailed', 503);
  }
}
