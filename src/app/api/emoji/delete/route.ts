import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { requireAdmin } from '@/lib/auth-guards';
import { UTApi } from 'uploadthing/server';
import { prisma } from '@/lib/prisma';
import { isUploadthingPictureUrl } from '@/lib/services/catalog-inventory';
import { deleteUnreferencedStoredImages } from '@/lib/services/stored-image-deletion';
import {
  canonicalStoredImageKey,
  isClaimableStoredFileKey,
} from '@/lib/services/stored-image-references';

const utapi = new UTApi();

// Only a picture on the UploadThing hosts the catalogue uses (`isUploadthingPictureUrl`) names a key
// that may be claimed, so an external URL never chooses a file. That check rejects a non-default port
// and a non-empty query (so a signed URL is refused as a request); the default port `:443` and a bare
// `?` normalize to the same URL and pass. Reference matching is wider: a signed stored URL of the file
// still names it (canonicalStoredImageKey ignores its query and fragment), so it keeps the file.
// The key is the URL's canonical key, the same one the database reads for that URL, and it must pass
// the claim boundary (isClaimableStoredFileKey).
function uploadThingFileKey(url: unknown) {
  if (typeof url !== 'string' || !isUploadthingPictureUrl(url)) return null;
  const key = canonicalStoredImageKey(url);
  return key && isClaimableStoredFileKey(key) ? key : null;
}

export async function DELETE(request: Request) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const { imageUrl } = await request.json();

    if (!imageUrl) {
      return NextResponse.json(
        { error: await apiText(request, 'imageUrlRequired') },
        { status: 400 }
      );
    }

    const fileKey = uploadThingFileKey(imageUrl);
    if (!fileKey) {
      return NextResponse.json(
        { error: await apiText(request, 'invalidImageUrl') },
        { status: 400 }
      );
    }

    // Only a canonical stored URL of this key keeps the file. An opaque stored URL never blocks it.
    const result = await deleteUnreferencedStoredImages(prisma, utapi, [fileKey]);
    if (result.inUse.length > 0) {
      return NextResponse.json({ error: await apiText(request, 'imageInUse') }, { status: 409 });
    }
    if (result.unconfirmed.length > 0) throw result.error ?? new Error('deletion not confirmed');

    return NextResponse.json({ message: await apiText(request, 'imageDeleted') });
  } catch (error) {
    console.error('Error deleting emoji:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteImageFailed') },
      { status: 500 }
    );
  }
}
