'use client';

import { useState } from 'react';
import Image from 'next/image';
import { ProductPlaceholder } from '@/components/ui/ProductPlaceholder';
import { isPersonalPicturePath } from '@/lib/personal-picture-path';
import { pictureSrc } from '@/lib/picture-src';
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
   * Until the picture has loaded, keep in its place the one that was shown before it, or the
   * placeholder when there was none. The parent must be `relative`, because both are laid over the
   * picture's box.
   */
  placeholderUntilLoaded?: boolean;
};

type LoadedProps = Omit<ProductImageProps, 'src'> & {
  src: string;
  /** Another picture is on the way and this one only fills its place. */
  replaced?: boolean;
  /** Something else is shown until this picture has loaded. */
  covered?: boolean;
  onSettled?: () => void;
};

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
  replaced,
  covered,
  onSettled,
}: LoadedProps) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const place = cn(className, replaced && 'absolute inset-0');

  if (failed) return <ProductPlaceholder className={place} label={placeholderLabel} />;

  const waiting = placeholderUntilLoaded && !loaded;
  return (
    <>
      {waiting && !covered && <ProductPlaceholder className={cn('absolute inset-0', className)} />}
      <Image
        src={src}
        alt={replaced ? '' : alt}
        width={size}
        height={size}
        // The optimizer keeps what it has shown, and it has no session to read a personal picture with.
        unoptimized={unoptimized || isPersonalPicturePath(src)}
        onLoad={() => {
          setLoaded(true);
          onSettled?.();
        }}
        onError={() => {
          setFailed(true);
          onSettled?.();
        }}
        className={cn(place, 'object-contain', waiting && 'opacity-0')}
      />
    </>
  );
}

/**
 * The one way a shopper sees a product or variant picture (AGE-2088): the picture when there is
 * one and it loads, otherwise our own placeholder drawing. No broken image and no font emoji.
 */
export function ProductImage({ src, ...props }: ProductImageProps) {
  const url = pictureSrc(src);
  // The last address that has loaded or failed, so the one on the screen.
  const [shown, setShown] = useState<string | null>(null);
  if (!url) {
    if (shown) setShown(null);
    return <ProductPlaceholder className={props.className} label={props.placeholderLabel} />;
  }
  const former = props.placeholderUntilLoaded && shown !== url ? shown : null;
  return (
    <>
      {former && <ProductImageLoader key={former} src={former} {...props} replaced />}
      <ProductImageLoader
        key={url}
        src={url}
        {...props}
        covered={!!former}
        onSettled={() => setShown(url)}
      />
    </>
  );
}
