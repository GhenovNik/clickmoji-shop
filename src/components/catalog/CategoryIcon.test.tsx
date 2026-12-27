import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { imageConfigDefault } from 'next/dist/shared/lib/image-config';
import { ImageConfigContext } from 'next/dist/shared/lib/image-config-context.shared-runtime';
import nextConfig from '../../../next.config';
import { Star } from 'lucide-react';
import manifest from '../../../docs/emoji-batches/age-1919/manifest.json';
import sections from '../../../docs/emoji-batches/age-2039-sections/manifest.json';
import { CategoryIcon } from '@/components/catalog/CategoryIcon';

function renderWithImageConfig(ui: React.ReactElement) {
  return render(
    <ImageConfigContext.Provider value={{ ...imageConfigDefault, ...nextConfig.images }}>
      {ui}
    </ImageConfigContext.Provider>
  );
}

// A Unicode emoji or any other font glyph on the tile would look different on every device.
const EMOJI = /\p{Extended_Pictographic}/u;

function expectGlyphFreeTile() {
  const fallback = screen.getByTestId('category-icon-fallback');
  expect(fallback.querySelector('svg')).not.toBeNull();
  expect(fallback.textContent).toBe('');
  expect(EMOJI.test(fallback.outerHTML)).toBe(false);
  expect(fallback.className).toContain('bg-muted');
  return fallback;
}

const props = {
  size: 56,
  imageClassName: 'size-14 object-contain',
  fallbackClassName: 'size-14',
};

describe('CategoryIcon fallback', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders all 23 catalogue illustrations independently of display language or order', () => {
    const seen = new Set<string>();
    for (const batch of [...manifest, ...sections]) {
      for (const cell of batch.cells) {
        const { unmount } = renderWithImageConfig(
          <CategoryIcon
            {...props}
            category={{ nameEn: cell.nameEn, isCustom: false, imageUrl: null }}
            label={cell.name}
          />
        );
        const src = screen.getByRole('img', { name: cell.name }).getAttribute('src');
        expect(src).toContain(`${batch.batch}-${cell.cell}.webp`);
        seen.add(src!);
        unmount();
      }
    }
    expect(seen.size).toBe(23);
  });

  it('skips a retired object but prefers a new custom image over the bundled one', () => {
    const category = {
      nameEn: 'Beverages',
      isCustom: true,
      imageUrl: 'https://utfs.io/f/XJky9LxgyH013uOurNyBbvMiWPE6cGNuA9azQh0HIRkdm5Le',
    };
    const view = renderWithImageConfig(
      <CategoryIcon {...props} category={category} label="Bebidas" />
    );
    expect(screen.getByRole('img')).toHaveAttribute('src', expect.stringContaining('002-6.webp'));
    view.unmount();
    renderWithImageConfig(
      <CategoryIcon
        {...props}
        category={{ ...category, imageUrl: 'https://utfs.io/f/new-drinks.webp' }}
        label="Bebidas"
      />
    );
    expect(screen.getByRole('img')).toHaveAttribute('src', expect.stringContaining('new-drinks'));
  });

  it('replaces a broken image with the neutral tile and its icon, named by the label', () => {
    renderWithImageConfig(
      <CategoryIcon
        {...props}
        category={{ imageUrl: 'https://utfs.io/f/missing-drinks.webp', isCustom: true }}
        label="Beverages"
      />
    );

    fireEvent.error(screen.getByRole('img', { name: 'Beverages' }));

    expect(screen.queryByRole('img', { name: 'Beverages' })?.tagName).toBe('SPAN');
    expect(document.querySelector('img')).toBeNull();
    expectGlyphFreeTile();
  });

  it('shows the tile without rendering an img when imageUrl is empty or whitespace', () => {
    for (const emptyUrl of [null, '', '   ']) {
      const { unmount } = renderWithImageConfig(
        <CategoryIcon {...props} category={{ imageUrl: emptyUrl, isCustom: true }} label="" />
      );

      expect(document.querySelector('img')).toBeNull();
      expect(expectGlyphFreeTile()).toHaveAttribute('aria-hidden', 'true');
      unmount();
    }
  });

  it('shows the tile, never the stored emoji, for a catalogue category without its own picture', () => {
    // A non-custom row of the catalogue still carries an emoji column; it is not read any more.
    const category = { imageUrl: null, isCustom: false, emoji: '🥬' };
    renderWithImageConfig(<CategoryIcon {...props} category={category} label="Vegetables" />);

    expect(
      screen.getByText((_, node) => node?.getAttribute('aria-label') === 'Vegetables')
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('🥬');
    expectGlyphFreeTile();
  });

  it('draws the given project icon instead of the basket', () => {
    renderWithImageConfig(
      <CategoryIcon {...props} category={{ imageUrl: null }} label="" icon={Star} />
    );

    expect(expectGlyphFreeTile().querySelector('svg')?.getAttribute('class')).toContain(
      'lucide-star'
    );
  });

  it('tries loading again when imageUrl changes after a previous failure', () => {
    const { rerender } = renderWithImageConfig(
      <CategoryIcon
        {...props}
        label="Beverages"
        category={{ imageUrl: 'https://utfs.io/f/broken.webp', isCustom: true }}
      />
    );

    fireEvent.error(screen.getByRole('img', { name: 'Beverages' }));
    expect(document.querySelector('img')).toBeNull();

    rerender(
      <ImageConfigContext.Provider value={{ ...imageConfigDefault, ...nextConfig.images }}>
        <CategoryIcon
          {...props}
          label="Beverages"
          category={{ imageUrl: 'https://utfs.io/f/fixed.webp', isCustom: true }}
        />
      </ImageConfigContext.Provider>
    );

    expect(document.querySelector('img')).toHaveAttribute('alt', 'Beverages');
  });

  it('tries the bundled illustration after a broken image, and only then the tile', () => {
    renderWithImageConfig(
      <CategoryIcon
        {...props}
        category={{
          nameEn: 'Beverages',
          isCustom: true,
          imageUrl: 'https://utfs.io/f/missing-drinks.webp',
        }}
        label="Beverages"
      />
    );

    const remote = screen.getByRole('img', { name: 'Beverages' });
    expect(remote).toHaveAttribute('loading', 'lazy');
    expect(new URL((remote as HTMLImageElement).src).searchParams.get('url')).toBe(
      'https://3kv5vvupx6.ufs.sh/f/missing-drinks.webp'
    );
    fireEvent.error(remote);
    const local = document.querySelector('img')!;
    expect(local.src).toContain('batch-age-1919-categories-002-6.webp');
    fireEvent.error(local);
    expect(document.querySelector('img')).toBeNull();
    expectGlyphFreeTile();
  });
});
