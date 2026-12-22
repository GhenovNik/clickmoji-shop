'use client';

import { useState } from 'react';
import Image from 'next/image';
import type { CatalogCategory } from '@/hooks/useCatalogCategories';
import { cn } from '@/lib/utils';

interface CategoryIconProps {
  category: Pick<CatalogCategory, 'imageUrl' | 'isCustom' | 'emoji'> & { name?: string };
  label: string;
  size: number;
  imageClassName: string;
  emojiClassName: string;
}

function initialOf(value: string | undefined): string {
  const first = Array.from(value?.trim() ?? '')[0];
  return first ? first.toLocaleUpperCase() : '';
}

export function CategoryIcon({
  category,
  label,
  size,
  imageClassName,
  emojiClassName,
}: CategoryIconProps) {
  // Remember the URL that failed rather than a boolean so a new URL retries automatically.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const trimmedUrl = category.imageUrl?.trim() ?? '';

  if (category.isCustom && category.imageUrl && trimmedUrl && failedUrl !== trimmedUrl) {
    return (
      <Image
        src={category.imageUrl}
        alt={label}
        width={size}
        height={size}
        loading="lazy"
        onError={() => setFailedUrl(trimmedUrl)}
        className={imageClassName}
      />
    );
  }

  const emoji = category.emoji?.trim() ?? '';
  const initial = initialOf(label) || initialOf(category.name);
  const fallbackSymbol = emoji || initial || '📦';
  const isFallbackTile = category.isCustom || !emoji;

  return (
    <span
      data-testid={isFallbackTile ? 'category-icon-fallback' : undefined}
      className={cn(
        emojiClassName,
        isFallbackTile &&
          'inline-flex items-center justify-center rounded-xl bg-muted text-foreground/80 font-semibold'
      )}
      aria-hidden={isFallbackTile || label === '' ? true : undefined}
    >
      {fallbackSymbol}
    </span>
  );
}
