import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import FavoriteCard from '@/components/favorites/FavoriteCard';
import ProductCard from '@/components/products/ProductCard';
import VariantMenu from '@/components/products/VariantMenu';
import ProductsTable from '@/components/admin/products/ProductsTable';
import ProductMoveModal from '@/components/admin/categories/ProductMoveModal';
import ShoppingListItem from '@/components/shopping/ShoppingListItem';
import { renderWithIntl } from '@/test/intl';

// AGE-1979, FR-13: the picture of a variant, then of its product, then one placeholder of ours. A
// cached answer of the previous release may still carry the stored emoji; no screen shows it.

const category = {
  id: 'dairy',
  name: 'Молочное',
  nameEn: 'Dairy',
  emoji: '🧺',
  order: 1,
  isCustom: false,
  imageUrl: null,
};
const variant = {
  id: 'whole',
  name: 'Цельное',
  nameEn: 'Whole',
  emoji: '🐄',
  imageUrl: null as string | null,
};
const bare = {
  id: 'milk',
  name: 'Молоко',
  nameEn: 'Milk',
  emoji: '🥛',
  // Before this task a picture was hidden while the flag was off.
  isCustom: false,
  imageUrl: null as string | null,
  categoryId: category.id,
  category,
  variants: [variant],
};
const pictured = { ...bare, imageUrl: '/milk.png' };
const ownPicture = { ...variant, imageUrl: '/whole.png' };
const item = (product: typeof bare, own: typeof variant | null) => ({
  id: 'row',
  isPurchased: false,
  product,
  variant: own,
});

const screens: Array<[string, (product: typeof bare) => React.ReactElement]> = [
  [
    'catalogue',
    (product) => (
      <ProductCard
        product={product}
        isSelected={false}
        isFavorite={false}
        showFavorite
        onToggle={vi.fn()}
        onToggleFavorite={vi.fn()}
      />
    ),
  ],
  [
    'variant menu',
    (product) => (
      <VariantMenu
        product={product}
        pickedVariantId={null}
        showFavorite
        onPick={vi.fn()}
        onClose={vi.fn()}
      />
    ),
  ],
  [
    'favorites',
    (product) => (
      <FavoriteCard
        favorite={{ id: 'f', productId: product.id, product, variant }}
        isSelected={false}
        onToggle={vi.fn()}
        onRemove={vi.fn()}
      />
    ),
  ],
  [
    'shopping list',
    (product) => (
      <ShoppingListItem item={item(product, variant)} onToggle={vi.fn()} onRemove={vi.fn()} />
    ),
  ],
  [
    'admin table',
    (product) => <ProductsTable products={[product]} onEdit={vi.fn()} onDelete={vi.fn()} />,
  ],
  [
    'admin move window',
    (product) => (
      <ProductMoveModal
        category={category}
        products={[product]}
        allCategories={[category]}
        onClose={vi.fn()}
        onMoveComplete={vi.fn()}
      />
    ),
  ],
];

const pictures = () =>
  screen.queryAllByRole('img').map((image) => decodeURIComponent(image.getAttribute('src') ?? ''));

describe.each(screens)('%s', (_name, render) => {
  it('shows the placeholder and no stored emoji without a picture', () => {
    const { baseElement } = renderWithIntl(render(bare));
    expect(screen.getAllByTestId('product-placeholder').length).toBeGreaterThan(0);
    expect(pictures()).toEqual([]);
    expect(baseElement.textContent).not.toMatch(/🥛|🐄/u);
  });

  it('shows the picture of the product, for a variant without its own too', () => {
    renderWithIntl(render(pictured));
    expect(pictures().length).toBeGreaterThan(0);
    for (const src of pictures()) expect(src).toContain('/milk.png');
  });
});

it('prefers the own picture of the variant in the list and in favorites', () => {
  renderWithIntl(
    <>
      <ShoppingListItem item={item(pictured, ownPicture)} onToggle={vi.fn()} onRemove={vi.fn()} />
      <FavoriteCard
        favorite={{ id: 'f', productId: 'milk', product: pictured, variant: ownPicture }}
        isSelected={false}
        onToggle={vi.fn()}
        onRemove={vi.fn()}
      />
    </>
  );
  expect(pictures()).toHaveLength(2);
  for (const src of pictures()) expect(src).toContain('/whole.png');
});

it('keeps the icon of a category', () => {
  renderWithIntl(<ProductsTable products={[bare]} onEdit={vi.fn()} onDelete={vi.fn()} />);
  expect(screen.getAllByText('🧺').length).toBeGreaterThan(0);
});

// AGE-2095: the picture follows its own fallback, whatever language the name is shown in.
it('shows an English-only picture and the Spanish name in the Spanish interface', () => {
  const picture = { imageUrl: null, localizedImages: { en: '/milk-en.png' } };
  const { container } = renderWithIntl(
    <ProductCard
      product={{ ...bare, ...picture }}
      isSelected={false}
      isFavorite={false}
      showFavorite
      onToggle={vi.fn()}
      onToggleFavorite={vi.fn()}
    />,
    { locale: 'es' }
  );
  expect(container.querySelector('img')?.getAttribute('src')).toContain('milk-en.png');
  expect(screen.getByText('Leche')).toHaveAttribute('lang', 'es');
});
