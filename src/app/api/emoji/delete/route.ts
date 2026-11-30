import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { requireAdmin } from '@/lib/auth-guards';
import { UTApi } from 'uploadthing/server';
import { prisma } from '@/lib/prisma';
import { isUploadthingPictureUrl } from '@/lib/services/catalog-inventory';
import { deleteUnreferencedStoredImages } from '@/lib/services/stored-image-deletion';
import { isDeletableStoredFileKey, storedFileKey } from '@/lib/services/stored-image-references';
import { legacyEnglishReferences } from '../../../../../scripts/lib/legacy-picture-references';

const utapi = new UTApi();

// UploadThing keys are long, uuid-based names. A tombstone matches its key as a substring of every
// reference, so a short key such as "jpg" would reject unrelated pictures. Refuse such a key before
// any claim, whatever the host.
const MIN_UPLOADTHING_KEY_LENGTH = 16;

// Only a picture on the UploadThing hosts the catalogue uses (`isUploadthingPictureUrl`). Any other
// host, a query or a port is refused before the key is claimed; the URL is never requested.
function uploadThingFileKey(url: unknown) {
  if (typeof url !== 'string' || !isUploadthingPictureUrl(url)) return null;
  const key = storedFileKey(url);
  return key && key.length >= MIN_UPLOADTHING_KEY_LENGTH ? key : null;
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
    if (!fileKey || !isDeletableStoredFileKey(fileKey)) {
      return NextResponse.json(
        { error: await apiText(request, 'invalidImageUrl') },
        { status: 400 }
      );
    }

    const result = await deleteUnreferencedStoredImages(
      prisma,
      utapi,
      [fileKey],
      legacyEnglishReferences
    );
    if (result.inUse.length > 0) {
      return NextResponse.json({ error: await apiText(request, 'imageInUse') }, { status: 409 });
    }

    return NextResponse.json({ message: await apiText(request, 'imageDeleted') });
  } catch (error) {
    console.error('Error deleting emoji:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteImageFailed') },
      { status: 500 }
    );
  }
}
