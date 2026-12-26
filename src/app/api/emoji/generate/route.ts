import sharp from 'sharp';
import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import {
  AI_INPUT_LIMITS,
  AiInputTooLargeError,
  readBoundedJsonBody,
} from '@/lib/ai-input-validation';
import { estimateEmojiPromptTokens } from '@/lib/ai-pricing';
import { requireAdmin } from '@/lib/auth-guards';
import { checkRateLimit, getRequestLocale, rateLimitResponse } from '@/lib/auth-security';
import { runImageAiCall } from '@/lib/image-ai-call';
import { logFailure } from '@/lib/log-failure';
import { generateEmojiImage, uploadEmojiImage } from '@/lib/services/emoji-assets';
import { recordEmojiLibraryItem } from '@/lib/services/emoji-library';
import {
  EmojiProviderUnavailableError,
  IMAGE_PROVIDER_UNAVAILABLE_CODE,
  summarizeEmojiGenerationFailure,
} from '@/lib/services/emoji-errors';

// The call to Google is ended after 50 seconds, and its cost must still be recorded.
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    // Authorization is enforced before any provider work starts.
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;
    const { session } = guard;

    const locale = getRequestLocale(request);
    const withPhoto = request.headers.get('x-product-photo') === '1';
    const parsedBody = await readBoundedJsonBody({
      request,
      maxBytes: withPhoto ? 256 * 1024 : AI_INPUT_LIMITS.EMOJI_GENERATE_BODY_MAX_BYTES,
      locale,
      namespace: 'errors',
    });
    if (!parsedBody.ok) return parsedBody.response;

    const {
      productName: rawProductName,
      description: rawDescription,
      name,
      nameEn,
      branded,
      referenceJpeg: photo,
    } = parsedBody.body;

    if (typeof rawProductName !== 'string' || rawProductName.trim().length === 0) {
      return NextResponse.json(
        { error: await apiText(request, 'productNameRequired') },
        { status: 400 }
      );
    }
    const productName = rawProductName.trim();
    if (productName.length > AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH) {
      return NextResponse.json(
        {
          error: await apiText(request, 'productNameTooLong', {
            max: AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH,
          }),
        },
        { status: 400 }
      );
    }

    let description: string | undefined;
    if (rawDescription !== undefined && rawDescription !== null && rawDescription !== '') {
      if (typeof rawDescription !== 'string') {
        return NextResponse.json(
          { error: await apiText(request, 'invalidEmojiDescription') },
          { status: 400 }
        );
      }
      const trimmedDescription = rawDescription.trim();
      if (trimmedDescription.length > AI_INPUT_LIMITS.MAX_EMOJI_DESCRIPTION_LENGTH) {
        return NextResponse.json(
          {
            error: await apiText(request, 'emojiDescriptionTooLong', {
              max: AI_INPUT_LIMITS.MAX_EMOJI_DESCRIPTION_LENGTH,
            }),
          },
          { status: 400 }
        );
      }
      if (trimmedDescription.length > 0) {
        description = trimmedDescription;
      }
    }

    if (
      (withPhoto
        ? branded !== true || typeof photo !== 'string' || !photo.startsWith('/9j/')
        : photo !== undefined) ||
      (branded !== undefined && typeof branded !== 'boolean') ||
      (name !== undefined &&
        name !== null &&
        (typeof name !== 'string' || name.length > AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH)) ||
      (nameEn !== undefined &&
        nameEn !== null &&
        (typeof nameEn !== 'string' || nameEn.length > AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH))
    ) {
      return NextResponse.json(
        { error: await apiText(request, 'invalidRequest') },
        { status: 400 }
      );
    }

    const userLimit = await checkRateLimit({
      key: `ai:emoji-generate:${session.user.id}`,
      limit: 20,
      windowMs: 60 * 60 * 1000,
    });
    if (!userLimit.allowed) {
      return rateLimitResponse(userLimit.resetAt, locale);
    }

    // Image generation is the only provider call of this route, so it is the only place where a
    // provider error can appear: FR-10 logging is applied here, and the catch below therefore only
    // ever sees a failure of the request itself.
    let referenceJpeg: string | undefined;
    if (typeof photo === 'string') {
      try {
        // Decode a single bounded JPEG and strip metadata before sending it to Gemini.
        const bytes = await sharp(Buffer.from(photo, 'base64'), { limitInputPixels: 384 * 384 })
          .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
          .jpeg()
          .toBuffer();
        referenceJpeg = bytes.toString('base64');
      } catch {
        return NextResponse.json(
          { error: await apiText(request, 'invalidRequest') },
          { status: 400 }
        );
      }
    }
    let generated: Awaited<ReturnType<typeof generateEmojiImage>>;
    try {
      const generation = await runImageAiCall(
        session.user,
        locale,
        () => generateEmojiImage({ productName, description, branded, referenceJpeg }),
        { branded, maxPromptTokens: estimateEmojiPromptTokens(productName, description, withPhoto) }
      );
      if (generation instanceof Response) return generation;
      generated = generation;
    } catch (error) {
      if (error instanceof AiInputTooLargeError) {
        return NextResponse.json(
          { error: await apiText(request, 'payloadTooLarge') },
          { status: 413 }
        );
      }
      // FR-10: the log carries allowlisted fields only, never the SDK message, body or cause.
      console.error('Error generating AI emoji:', summarizeEmojiGenerationFailure(error));
      if (error instanceof EmojiProviderUnavailableError) {
        return NextResponse.json(
          {
            error: await apiText(request, 'imageProviderUnavailable'),
            code: IMAGE_PROVIDER_UNAVAILABLE_CODE,
          },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { error: await apiText(request, 'generateEmojiFailed') },
        { status: 500 }
      );
    }

    // A paid picture is kept at once: normalized, stored and recorded in the library, so closing
    // the form or generating again never loses it. The form only links the returned URL.
    const { imageUrl } = await uploadEmojiImage({
      imageBuffer: generated.imageBuffer,
      productName,
    });
    const libraryEntry = {
      imageUrl,
      name: String(name || productName),
      nameEn: typeof nameEn === 'string' ? nameEn : null,
      source: 'generated' as const,
    };
    // One retry; if the library still cannot be written the picture is returned anyway, and the
    // response says so instead of claiming it is in the library.
    const libraryRecorded = Boolean(
      (await recordEmojiLibraryItem(libraryEntry)) ?? (await recordEmojiLibraryItem(libraryEntry))
    );

    return NextResponse.json({
      imageUrl,
      libraryRecorded,
      message: await apiText(
        request,
        libraryRecorded ? 'emojiGeneratedSaved' : 'emojiGeneratedNotSaved'
      ),
      provider: generated.provider,
      model: generated.model,
      promptVersion: generated.promptVersion,
      cacheKey: generated.cacheKey,
    });
  } catch (error) {
    // A guard, the rate limit, the body or the storage of the finished picture. The text of a
    // database error can quote a row, so only the class and the code are written.
    logFailure('Error generating AI emoji:', error);
    return NextResponse.json(
      { error: await apiText(request, 'generateEmojiFailed') },
      { status: 500 }
    );
  }
}
