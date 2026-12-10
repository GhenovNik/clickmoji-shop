'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/auth-guards';
import { isCatalogPreviewUrl } from '@/lib/http-url';
import { prisma } from '@/lib/prisma';
import { labelMainImage, MAIN_IMAGE_LABELS } from '@/lib/services/image-locale-report';

type MarkError = 'unavailable' | 'forbidden' | 'invalid' | 'stale';

export async function markMainImage(
  id: string,
  imageUrl: string,
  version: string,
  _previous: MarkError | null,
  form: FormData
): Promise<MarkError | null> {
  const guard = await requireAdmin();
  if (guard instanceof Response) return guard.status === 503 ? 'unavailable' : 'forbidden';

  const timestamp = typeof version === 'string' ? Date.parse(version) : NaN;
  const label = form.get('label');
  const validated = MAIN_IMAGE_LABELS.find((value) => value === label);
  if (
    !validated ||
    typeof id !== 'string' ||
    !id ||
    typeof imageUrl !== 'string' ||
    !Number.isFinite(timestamp) ||
    !isCatalogPreviewUrl(imageUrl)
  )
    return 'invalid';

  try {
    const { count } = await labelMainImage(prisma, id, imageUrl, new Date(timestamp), validated);
    if (count !== 1) return 'stale';
  } catch {
    return 'unavailable';
  }

  revalidatePath('/admin/image-locales');
  return null;
}
