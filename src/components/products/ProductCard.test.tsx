import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import ProductCard from '@/components/products/ProductCard';
import FavoriteCard from '@/components/favorites/FavoriteCard';
import ProductSelectionBar from '@/components/products/ProductSelectionBar';
import type { Product } from '@/hooks/useProductSelection';
import type { FavoriteProduct } from '@/hooks/useFavorites';
import { renderWithIntl } from '@/test/intl';

// Catalogue cards show the product in the active language: its name, its variants and, for
// pictures with packaging text, the picture made for that language.

const product: Product = {
  id: 'milk',
  name: 'Молоко',
  nameEn: 'Milk',
  isCustom: true,
  imageUrl: '/uploads/milk-ru.png',
  localizedImages: { en: '/uploads/milk-en.png' },
  variants: [{ id: 'v-1', name: 'Обезжиренное', nameEn: 'Skimmed' }],
  category: {
    id: 'dairy',
    name: 'Молочное',
    nameEn: 'Dairy',
    emoji: '🥛',
    isCustom: false,
    imageUrl: null,
  },
};

function renderCard(
  item: Product,
  locale: 'ru' | 'en',
  isSelected = false,
  selectedVariantId: string | null = null
) {
  const handlers = {
    onToggle: vi.fn(),
    onSelectVariant: vi.fn(),
    onToggleFavorite: vi.fn(),
    onToggleVariantFavorite: vi.fn(),
  };
  renderWithIntl(
    <ProductCard
      product={item}
      isSelected={isSelected}
      isFavorite={false}
      showFavorite
      selectedVariantId={selectedVariantId}
      favoriteVariantIds={new Set()}
      {...handlers}
    />,
    { locale }
  );
  return handlers;
}

const pictureSrc = (alt: string) =>
  decodeURIComponent(screen.getByRole('img', { name: alt }).getAttribute('src') ?? '');

describe('a product card', () => {
  it('shows the English name, variant and picture in English', () => {
    renderCard(product, 'en', true);

    expect(screen.getByText('Milk')).toBeTruthy();
    expect(screen.queryByText('Молоко')).toBeNull();
    expect(screen.getByRole('button', { name: 'Variants · 1' })).toBeTruthy();
    expect(screen.getByTitle('Add to favorites')).toBeTruthy();
    expect(pictureSrc('Milk')).toContain('milk-en.png');
  });

  it('keeps the main picture in English when there is no English one', () => {
    renderCard({ ...product, localizedImages: null }, 'en');

    expect(pictureSrc('Milk')).toContain('milk-ru.png');
  });

  it('falls back to the Russian name in English when the translation is missing', () => {
    renderCard({ ...product, nameEn: '' }, 'en');

    const name = screen.getByText('Молоко');
    expect(name.getAttribute('lang')).toBe('ru');
  });

  it('shows the Russian name and the main picture in Russian', () => {
    renderCard(product, 'ru', true);

    expect(screen.getByText('Молоко').getAttribute('lang')).toBe('ru');
    expect(screen.getByRole('button', { name: 'Варианты · 1' })).toBeTruthy();
    expect(screen.getByTitle('Добавить в избранное')).toBeTruthy();
    expect(pictureSrc('Молоко')).toContain('milk-ru.png');
  });
});

describe('the image placeholder of a product card', () => {
  it('shows an aria-hidden placeholder until the picture loads', () => {
    renderCard(product, 'ru');

    const placeholder = screen.getByTestId('product-placeholder');
    expect(placeholder.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('img', { name: 'Молоко' })).toBeTruthy();
  });

  it('hides the placeholder and shows the picture once it loads', async () => {
    renderCard(product, 'ru');

    fireEvent.load(screen.getByRole('img', { name: 'Молоко' }));

    // next/image delivers onLoad after img.decode() settles, so the swap is async.
    await waitFor(() => expect(screen.queryByTestId('product-placeholder')).toBeNull());
    expect(screen.getByRole('img', { name: 'Молоко' })).toBeTruthy();
  });

  it('keeps the placeholder and drops the broken picture when loading fails', () => {
    renderCard(product, 'ru');

    fireEvent.error(screen.getByRole('img', { name: 'Молоко' }));

    expect(screen.getByTestId('product-placeholder')).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'Молоко' })).toBeNull();
  });

  it('shows the placeholder for a product without a picture', () => {
    const withoutImage: Product = { ...product, imageUrl: null, localizedImages: null };
    renderCard(withoutImage, 'ru');

    expect(screen.getByTestId('product-placeholder')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });
});

describe('the image placeholder of a product card across a change of picture address', () => {
  const addressA = product;
  const addressB = { ...product, imageUrl: '/uploads/milk-ru-2.png' };

  function renderCardRerenderable(item: Product) {
    const handlers = {
      onToggle: vi.fn(),
      onSelectVariant: vi.fn(),
      onToggleFavorite: vi.fn(),
      onToggleVariantFavorite: vi.fn(),
    };
    const card = (next: Product) => (
      <ProductCard
        product={next}
        isSelected={false}
        isFavorite={false}
        showFavorite
        selectedVariantId={null}
        favoriteVariantIds={new Set()}
        {...handlers}
      />
    );
    const utils = renderWithIntl(card(item), { locale: 'ru' });
    return { ...utils, rerenderWith: (next: Product) => utils.rerender(card(next)) };
  }

  it('has opacity-0 until the picture loads and none afterwards (AC-7)', async () => {
    renderCard(product, 'ru');

    const img = screen.getByRole('img', { name: 'Молоко' });
    expect(img.className).toContain('opacity-0');

    fireEvent.load(img);

    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'Молоко' }).className).not.toContain('opacity-0')
    );
    expect(screen.queryByTestId('product-placeholder')).toBeNull();
  });

  it('returns to the placeholder for the new address after a load on the old one (AC-8)', async () => {
    const { rerenderWith } = renderCardRerenderable(addressA);
    fireEvent.load(screen.getByRole('img', { name: 'Молоко' }));
    await waitFor(() => expect(screen.queryByTestId('product-placeholder')).toBeNull());

    rerenderWith(addressB);

    const placeholder = screen.getByTestId('product-placeholder');
    expect(placeholder.getAttribute('aria-hidden')).toBe('true');
    const img = screen.getByRole('img', { name: 'Молоко' });
    expect(pictureSrc('Молоко')).toContain('milk-ru-2.png');
    expect(img.className).toContain('opacity-0');

    fireEvent.load(img);

    await waitFor(() => expect(screen.queryByTestId('product-placeholder')).toBeNull());
    expect(screen.getByRole('img', { name: 'Молоко' }).className).not.toContain('opacity-0');
  });

  it('mounts and loads the new address after the old one failed (AC-9)', async () => {
    const { rerenderWith } = renderCardRerenderable(addressA);
    fireEvent.error(screen.getByRole('img', { name: 'Молоко' }));
    expect(screen.queryByRole('img')).toBeNull();

    rerenderWith(addressB);

    expect(pictureSrc('Молоко')).toContain('milk-ru-2.png');
    const img = screen.getByRole('img', { name: 'Молоко' });
    expect(img.className).toContain('opacity-0');
    expect(screen.getByTestId('product-placeholder')).toBeTruthy();

    fireEvent.load(img);

    await waitFor(() => expect(screen.queryByTestId('product-placeholder')).toBeNull());
    expect(screen.getByRole('img', { name: 'Молоко' }).className).not.toContain('opacity-0');
  });

  it('shows the placeholder again when the address disappears and comes back (AC-10)', async () => {
    const { rerenderWith } = renderCardRerenderable(addressA);
    fireEvent.load(screen.getByRole('img', { name: 'Молоко' }));
    await waitFor(() => expect(screen.queryByTestId('product-placeholder')).toBeNull());

    rerenderWith({ ...product, imageUrl: null });
    expect(screen.getByTestId('product-placeholder')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();

    rerenderWith(addressB);

    expect(screen.getByTestId('product-placeholder')).toBeTruthy();
    const img = screen.getByRole('img', { name: 'Молоко' });
    expect(img.className).toContain('opacity-0');

    fireEvent.load(img);

    await waitFor(() => expect(screen.queryByTestId('product-placeholder')).toBeNull());
    expect(screen.getByRole('img', { name: 'Молоко' }).className).not.toContain('opacity-0');
  });

  it('ignores a late load or error from the previous address after the switch (AC-11)', async () => {
    const { rerenderWith } = renderCardRerenderable(addressA);
    const stale = screen.getByRole('img', { name: 'Молоко' });

    rerenderWith(addressB);

    fireEvent.load(stale);
    fireEvent.error(stale);

    const img = screen.getByRole('img', { name: 'Молоко' });
    expect(pictureSrc('Молоко')).toContain('milk-ru-2.png');
    expect(img.className).toContain('opacity-0');
    expect(screen.getByTestId('product-placeholder')).toBeTruthy();
  });
});

describe('the variants of a product card', () => {
  it('stay hidden behind a small button until it is pressed', () => {
    renderCard(product, 'en');

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Skimmed')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Variants · 1' }));

    const menu = screen.getByRole('dialog', { name: 'Milk: variants' });
    expect(menu.textContent).toContain('Skimmed');
  });

  it('pick the variant for the product and close the menu', () => {
    const handlers = renderCard(product, 'ru');

    fireEvent.click(screen.getByRole('button', { name: 'Варианты · 1' }));
    fireEvent.click(screen.getByTestId('variant-card'));

    expect(handlers.onSelectVariant).toHaveBeenCalledWith(product, 'v-1');
    expect(handlers.onToggle).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('show the picked variant on the card', () => {
    renderCard(product, 'en', true, 'v-1');

    expect(screen.getByRole('button', { name: 'Skimmed' })).toBeTruthy();
  });

  it('star a variant on its own, not the product', () => {
    const handlers = renderCard(product, 'en');

    fireEvent.click(screen.getByRole('button', { name: 'Variants · 1' }));
    const menu = screen.getByRole('dialog');
    fireEvent.click(menu.querySelector('[title="Add to favorites"]') as HTMLElement);

    expect(handlers.onToggleVariantFavorite).toHaveBeenCalledWith('v-1');
    expect(handlers.onToggleFavorite).not.toHaveBeenCalled();
  });
});

describe('the picture of a picked variant', () => {
  const withPictures: Product = {
    ...product,
    variants: [
      {
        id: 'skimmed',
        name: 'Обезжиренное',
        nameEn: 'Skimmed',
        imageUrl: '/uploads/skimmed-ru.png',
        localizedImages: { en: '/uploads/skimmed-en.png' },
      },
      { id: 'whole', name: 'Цельное', nameEn: 'Whole', imageUrl: '/uploads/whole.png' },
      { id: 'plain', name: 'Обычное', nameEn: 'Plain' },
    ],
  };

  function renderChoice(locale: 'ru' | 'en' = 'ru') {
    const card = (variantId: string | null, isSelected: boolean) => (
      <ProductCard
        product={withPictures}
        isSelected={isSelected}
        isFavorite={false}
        showFavorite
        selectedVariantId={variantId}
        favoriteVariantIds={new Set()}
        onToggle={vi.fn()}
        onSelectVariant={vi.fn()}
        onToggleFavorite={vi.fn()}
      />
    );
    const utils = renderWithIntl(card(null, false), { locale });
    return {
      pick: (variantId: string | null) => utils.rerender(card(variantId, true)),
      takeBack: () => utils.rerender(card(null, false)),
    };
  }

  const pictures = () => [...screen.getByTestId('product-card').querySelectorAll('img')];
  /** What a person sees: the pictures that are not transparent. */
  const seen = () =>
    pictures()
      .filter((img) => !img.className.includes('opacity-0'))
      .map((img) => decodeURIComponent(img.getAttribute('src') ?? ''));
  const coming = () => pictures().find((img) => img.className.includes('opacity-0'))!;
  async function arrive(file: string) {
    fireEvent.load(coming());
    await waitFor(() => expect(seen()).toEqual([expect.stringContaining(file)]));
    expect(pictures()).toHaveLength(1);
  }

  it.each([
    ['ru', 'milk-ru.png', 'skimmed-ru.png'],
    ['en', 'milk-en.png', 'skimmed-en.png'],
  ] as const)('is shown in %s, and the one of the product returns', async (locale, own, picked) => {
    const { pick, takeBack } = renderChoice(locale);
    await arrive(own);

    pick('skimmed');
    // Until the new picture is there, the former one stays: no empty tile in between.
    expect(seen()).toEqual([expect.stringContaining(own)]);
    expect(screen.queryByTestId('product-placeholder')).toBeNull();
    await arrive(picked);

    takeBack();
    expect(seen()).toEqual([expect.stringContaining(picked)]);
    expect(screen.queryByTestId('product-placeholder')).toBeNull();
    await arrive(own);
  });

  it('changes from one variant to another without the picture of the product in between', async () => {
    const { pick } = renderChoice();
    await arrive('milk-ru.png');
    pick('skimmed');
    await arrive('skimmed-ru.png');

    pick('whole');
    expect(seen()).toEqual([expect.stringContaining('skimmed-ru.png')]);
    await arrive('whole.png');
  });

  it('is the one of the product, untouched, when the variant has none', async () => {
    const { pick } = renderChoice();
    await arrive('milk-ru.png');
    const [before] = pictures();

    pick('plain');

    expect(pictures()).toEqual([before]);
    expect(seen()).toEqual([expect.stringContaining('milk-ru.png')]);
  });

  it('that does not load gives way to the placeholder, as in the menu of the variants', async () => {
    const { pick, takeBack } = renderChoice();
    await arrive('milk-ru.png');
    pick('skimmed');
    fireEvent.error(coming());
    expect(pictures()).toEqual([]);
    expect(screen.getByTestId('product-placeholder')).toBeTruthy();

    takeBack();
    await arrive('milk-ru.png');
    expect(screen.queryByTestId('product-placeholder')).toBeNull();
  });

  it('leaves the name of the card to the product', async () => {
    const { pick } = renderChoice('en');
    await arrive('milk-en.png');
    pick('skimmed');
    expect(screen.getByTestId('product-card')).toHaveAccessibleName('Milk Milk');
    await arrive('skimmed-en.png');
    expect(screen.getByTestId('product-card')).toHaveAccessibleName('Milk Milk');
  });
});

describe('a favorite card', () => {
  const favorite: FavoriteProduct = { id: 'fav-1', productId: product.id, product };

  it('shows the English name and picture in English', () => {
    renderWithIntl(
      <FavoriteCard favorite={favorite} isSelected={false} onToggle={vi.fn()} onRemove={vi.fn()} />,
      { locale: 'en' }
    );

    expect(screen.getByText('Milk').getAttribute('lang')).toBe('en');
    expect(screen.getByTitle('Remove from favorites')).toBeTruthy();
    expect(pictureSrc('Milk')).toContain('milk-en.png');
  });

  it('shows a starred variant as a card of its own and selects it by its own key', () => {
    const onToggle = vi.fn();
    const onRemove = vi.fn();
    const variantFavorite: FavoriteProduct = {
      ...favorite,
      id: 'vfav-1',
      variant: {
        id: 'v-1',
        name: 'Обезжиренное',
        nameEn: 'Skimmed',
        imageUrl: null,
      },
    };
    renderWithIntl(
      <FavoriteCard
        favorite={variantFavorite}
        isSelected={false}
        onToggle={onToggle}
        onRemove={onRemove}
      />,
      { locale: 'en' }
    );

    expect(screen.getByText('Skimmed').getAttribute('lang')).toBe('en');
    expect(screen.queryByText('Milk')).toBeNull();
    fireEvent.click(screen.getByText('Skimmed'));
    expect(onToggle).toHaveBeenCalledWith('variant:v-1');
    fireEvent.click(screen.getByTitle('Remove from favorites'));
    expect(onRemove).toHaveBeenCalledWith(variantFavorite);
  });
});

describe('the selection bar', () => {
  it('speaks the active language', () => {
    renderWithIntl(
      <ProductSelectionBar count={2} adding={false} onAddToList={vi.fn()} isAuthenticated />,
      { locale: 'en' }
    );

    expect(screen.getByText('Selected: 2')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add' })).toBeTruthy();
  });
});
