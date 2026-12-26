import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { requireAdmin } from '@/lib/auth-guards';
import { UTApi } from 'uploadthing/server';
import { prisma } from '@/lib/prisma';
import { deleteUnreferencedStoredImages } from '@/lib/services/stored-image-deletion';
import {
  canonicalStoredImageKey,
  isClaimableStoredFileKey,
} from '@/lib/services/stored-image-references';
import { logFailure } from '@/lib/log-failure';

const utapi = new UTApi();

// Stored signed URLs protect their files, while the admin command accepts unsigned URLs only.
function uploadThingFileKey(url: unknown) {
  if (typeof url !== 'string') return null;
  const key = canonicalStoredImageKey(url);
  return key && isClaimableStoredFileKey(key) && !new URL(url).search ? key : null;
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
    logFailure('Error deleting emoji:', error);
    return NextResponse.json(
      { error: await apiText(request, 'deleteImageFailed') },
      { status: 500 }
    );
  }
}
