import { UTApi } from 'uploadthing/server';
import { CURRENT_PICTURE_HOST, isUploadthingPictureUrl } from '@/lib/http-url';
import { OperatorError } from '@/lib/operator-error';
import { NORMALIZED_EMOJI_MIME } from '@/lib/services/emoji-image-normalize';

// The batch CLI uploads accepted WebPs without loading generation providers or the web UI.
export type NormalizedUpload = {
  imageBuffer: Buffer;
  productName?: string;
  utapi?: UTApi;
};

function emojiFileName(productName?: string) {
  const slug = productName?.toLowerCase().trim().replace(/\s+/g, '-') || 'product';
  return `ai-emoji-${slug}-${Date.now()}.webp`;
}

// Stores a picture that is already normalized (a WebP from normalizeEmojiImage).
export async function uploadNormalizedEmojiImage({
  imageBuffer,
  productName,
  utapi = new UTApi(),
}: NormalizedUpload) {
  const fileName = emojiFileName(productName);
  const file = new File([new Uint8Array(imageBuffer)], fileName, { type: NORMALIZED_EMOJI_MIME });
  const uploadResult = await utapi.uploadFiles(file);

  if (!uploadResult || uploadResult.error) {
    throw new OperatorError('Failed to upload image to storage');
  }

  const imageUrl = uploadResult.data?.ufsUrl;
  if (!imageUrl) {
    throw new OperatorError('Upload succeeded but no URL returned');
  }

  if (
    !isUploadthingPictureUrl(imageUrl) ||
    !imageUrl.startsWith(`https://${CURRENT_PICTURE_HOST}/f/`)
  ) {
    throw new OperatorError('Unexpected UploadThing picture URL');
  }

  return {
    imageUrl,
    fileName,
  };
}
