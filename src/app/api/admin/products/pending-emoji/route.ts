import { NextResponse } from 'next/server';
import { AI_INPUT_LIMITS, readBoundedJsonBody } from '@/lib/ai-input-validation';
import { estimateEmojiPromptTokens } from '@/lib/ai-pricing';
import { requireAdmin, requireUser } from '@/lib/auth-guards';
import {
  checkRateLimit,
  getRequestLocale,
  getServerTranslator,
  rateLimitResponse,
} from '@/lib/auth-security';
import { runImageAiCall } from '@/lib/image-ai-call';
import { prisma } from '@/lib/prisma';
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

export const maxDuration = 60;

export async function GET(request: Request) {
  const guard = await requireAdmin();
  if (guard instanceof Response) return guard;
  const userId = guard.session.user.id;
  const scope = new URL(request.url).searchParams.get('scope');
  try {
    const ids = scope === null ? undefined : await readPendingEmojiScope(scope, userId);
    if (ids === null) return failure(request, 'notFound', 404);
    const products = await findPendingEmojiProducts(userId, ids);
    return NextResponse.json(
      {
        products,
        available: pendingEmojiProviderAvailable(),
        previews: ids ? await readEmojiPreviews(products.map(({ id }) => id)) : {},
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch {
    return failure(request, 'unavailable', 503);
  }
}

function failure(
  request: Request,
  key: 'notFound' | 'unavailable' | 'attempted' | 'generateFailed' | 'saveFailed',
  status: number
) {
  const t = getServerTranslator(getRequestLocale(request));
  return NextResponse.json({ error: t(`api.pendingEmoji.${key}`) }, { status });
}

// An administrator and the owner of a private product take the same steps: a scope belongs to one
// user and names only the products that user has just created. The queue (GET) stays with admins.
async function change(request: Request, action: 'generate' | 'save') {
  const guard = await requireUser();
  if (guard instanceof Response) return guard;
  const user = guard.session.user;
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
    return failure(request, 'notFound', 400);
  if (typeof productId !== 'string') return failure(request, 'notFound', 404);
  try {
    const ids = await readPendingEmojiScope(scope, user.id);
    if (!ids?.includes(productId)) return failure(request, 'notFound', 404);

    const [product] = await findPendingEmojiProducts(user.id, [productId]);
    if (!product) return failure(request, 'notFound', 404);

    const { imageUrl } = (await readEmojiPreviews([productId]))[productId] ?? {};
    if (action === 'save') {
      if (!imageUrl || !canonicalStoredImageKey(imageUrl))
        return failure(request, 'saveFailed', 409);
      // The conditional write also protects a picture saved after preview or in another tab.
      // The storage trigger checks the file in this same write.
      const result = await prisma.product.updateMany({
        where: pendingEmojiWhere(user.id, [productId]),
        data: { imageUrl, imageTextLocale: null, isCustom: true, emojiPending: false },
      });
      if (!result.count) return failure(request, 'notFound', 404);
      return NextResponse.json({ imageUrl });
    }

    if (imageUrl) return NextResponse.json({ imageUrl });
    if (!pendingEmojiProviderAvailable()) return failure(request, 'unavailable', 503);

    if (!(await claimEmojiAttempt(productId))) return failure(request, 'attempted', 409);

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
    const generated = await runImageAiCall(
      user,
      locale,
      () => generateEmojiImage({ productName, branded, provider: 'gemini' }),
      { provider: 'gemini', branded, maxPromptTokens: estimateEmojiPromptTokens(productName) }
    );
    if (generated instanceof Response) {
      await releaseUnusedEmojiAttempt(productId);
      return generated;
    }

    const preview = await uploadEmojiImage({ imageBuffer: generated.imageBuffer, productName });
    // Keep the picture in the library even if the admin closes the page before saving. A private
    // product does not enter the shared library: its name belongs to its owner only.
    if (user.role === 'ADMIN') {
      await recordEmojiLibraryItem({
        ...preview,
        name: productName,
        nameEn: product.nameEn,
        source: 'generated',
      });
    }
    await storeEmojiPreview(productId, preview.imageUrl);
    return NextResponse.json({ imageUrl: preview.imageUrl });
  } catch (error) {
    console.error('Pending emoji operation failed:', summarizeEmojiGenerationFailure(error));
    return action === 'save'
      ? failure(request, 'saveFailed', 500)
      : failure(request, 'generateFailed', 503);
  }
}

export function POST(request: Request) {
  return change(request, 'generate');
}

export function PUT(request: Request) {
  return change(request, 'save');
}
