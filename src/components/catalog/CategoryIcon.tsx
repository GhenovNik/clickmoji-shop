import Image from 'next/image';
import type { CatalogCategory } from '@/hooks/useCatalogCategories';

interface CategoryIconProps {
  category: Pick<CatalogCategory, 'imageUrl' | 'isCustom' | 'emoji'>;
  label: string;
  size: number;
  imageClassName: string;
  emojiClassName: string;
}

export function CategoryIcon({
  category,
  label,
  size,
  imageClassName,
  emojiClassName,
}: CategoryIconProps) {
  if (category.isCustom && category.imageUrl) {
    return (
      <Image
        src={category.imageUrl}
        alt={label}
        width={size}
        height={size}
        loading="lazy"
        className={imageClassName}
      />
    );
  }

  return (
    <span className={emojiClassName} aria-hidden={label === '' ? true : undefined}>
      {category.emoji}
    </span>
  );
}
