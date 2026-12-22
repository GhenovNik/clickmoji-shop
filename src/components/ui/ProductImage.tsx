'use client';

import { useState } from 'react';
import Image from 'next/image';
import { ProductPlaceholder } from '@/components/ui/ProductPlaceholder';
import { cn } from '@/lib/utils';

export type ProductImageProps = {
  /** The chosen picture address, or nothing for the placeholder. */
  src: string | null | undefined;
  alt: string;
  /** Intrinsic width and height passed to next/image. */
  size: number;
  /** Size and layout classes shared by the picture and the placeholder. */
  className?: string;
  /** Names the placeholder when nothing else next to it names the product. */
  placeholderLabel?: string;
  unoptimized?: boolean;
  /**
   * Keep the placeholder visible under the picture until it has loaded. The parent must be
   * `relative`, because the placeholder is laid over the picture's box.
   */
  placeholderUntilLoaded?: boolean;
};

type LoadedProps = Omit<ProductImageProps, 'src'> & { src: string };

// Owns the load lifecycle of exactly one picture address. ProductImage keys this component by the
// address, so a new address remounts it and a late load or error from the previous address can
// only reach a detached element.
function ProductImageLoader({
  src,
  alt,
  size,
  className,
  placeholderLabel,
  unoptimized,
  placeholderUntilLoaded,
}: LoadedProps) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  if (failed) return <ProductPlaceholder className={className} label={placeholderLabel} />;

  const waiting = placeholderUntilLoaded && !loaded;
  return (
    <>
      {waiting && <ProductPlaceholder className={cn('absolute inset-0', className)} />}
      <Image
        src={src}
        alt={alt}
        width={size}
        height={size}
        unoptimized={unoptimized}
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
        className={cn(className, 'object-contain', waiting && 'opacity-0')}
      />
    </>
  );
}

/**
 * The one way a shopper sees a product or variant picture (AGE-2088): the picture when there is
 * one and it loads, otherwise our own placeholder drawing. No broken image and no font emoji.
 */
export function ProductImage({ src, ...props }: ProductImageProps) {
  const url = typeof src === 'string' && src.trim() ? src : null;
  if (!url)
    return <ProductPlaceholder className={props.className} label={props.placeholderLabel} />;
  return <ProductImageLoader key={url} src={url} {...props} />;
}
