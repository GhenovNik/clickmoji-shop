'use client';

import { useState } from 'react';
import Image from 'next/image';
import { ShoppingBasket, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

interface CategoryIconProps {
  category: { imageUrl?: string | null; isCustom?: boolean };
  label: string;
  size: number;
  imageClassName: string;
  /** Size and layout of the fallback tile. */
  fallbackClassName: string;
  /** The drawing on the fallback tile; a category of the catalogue gets the basket. */
  icon?: LucideIcon;
}

/**
 * A category's own picture, or a neutral tile with a project icon (AGE-2088). The stored category
 * emoji is never shown: a font glyph looks different on every device.
 */
export function CategoryIcon({
  category,
  label,
  size,
  imageClassName,
  fallbackClassName,
  icon: Icon = ShoppingBasket,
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

  return (
    <span
      data-testid="category-icon-fallback"
      className={cn(
        fallbackClassName,
        'inline-flex items-center justify-center rounded-xl bg-muted text-foreground/60'
      )}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    >
      <Icon className="size-3/5" strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
}
