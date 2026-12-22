import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { imageConfigDefault } from 'next/dist/shared/lib/image-config';
import { ImageConfigContext } from 'next/dist/shared/lib/image-config-context.shared-runtime';
import nextConfig from '../../../next.config';
import { CategoryIcon } from '@/components/catalog/CategoryIcon';
import CategoryShowcase from '@/components/landing/CategoryShowcase';
import { renderWithIntl } from '@/test/intl';

function renderWithImageConfig(ui: React.ReactElement) {
  return render(
    <ImageConfigContext.Provider value={{ ...imageConfigDefault, ...nextConfig.images }}>
      {ui}
    </ImageConfigContext.Provider>
  );
}

describe('CategoryIcon fallback', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('replaces a broken image with a neutral fallback tile showing the category emoji', () => {
    renderWithImageConfig(
      <CategoryIcon
        category={{
          imageUrl: 'https://utfs.io/f/missing-drinks.webp',
          isCustom: true,
          emoji: '🥤',
          name: 'Beverages',
        }}
        label="Beverages"
        size={56}
        imageClassName="size-14 object-contain"
        emojiClassName="flex size-14 items-center justify-center text-4xl leading-none"
      />
    );

    const img = screen.getByRole('img', { name: 'Beverages' });
    fireEvent.error(img);

    expect(screen.queryByRole('img')).toBeNull();
    const fallback = screen.getByTestId('category-icon-fallback');
    expect(fallback).toHaveTextContent('🥤');
    expect(fallback.className).toContain('bg-muted');
  });

  it('shows the neutral fallback tile without rendering an img when imageUrl is empty or whitespace', () => {
    for (const emptyUrl of [null, '', '   ']) {
      const { unmount } = renderWithImageConfig(
        <CategoryIcon
          category={{
            imageUrl: emptyUrl,
            isCustom: true,
            emoji: '🌾',
            name: 'Grains & Pasta',
          }}
          label="Grains & Pasta"
          size={56}
          imageClassName="size-14 object-contain"
          emojiClassName="flex size-14 items-center justify-center text-4xl leading-none"
        />
      );

      expect(screen.queryByRole('img')).toBeNull();
      const fallback = screen.getByTestId('category-icon-fallback');
      expect(fallback).toHaveTextContent('🌾');
      expect(fallback.className).toContain('bg-muted');
      unmount();
    }
  });

  it('falls back to the uppercase initial when both image and emoji are unavailable', () => {
    const { container } = renderWithImageConfig(
      <CategoryIcon
        category={{
          imageUrl: 'https://utfs.io/f/missing-fish.webp',
          isCustom: true,
          emoji: '   ',
          name: 'Рыба и морепродукты',
        }}
        label=""
        size={56}
        imageClassName="size-14 object-contain"
        emojiClassName="flex size-14 items-center justify-center text-4xl leading-none"
      />
    );

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    fireEvent.error(img!);

    expect(container.querySelector('img')).toBeNull();
    const fallback = screen.getByTestId('category-icon-fallback');
    expect(fallback).toHaveTextContent('Р');
    expect(fallback).toHaveAttribute('aria-hidden', 'true');
  });

  it('tries loading again when imageUrl changes after a previous failure', () => {
    const props = {
      label: 'Beverages',
      size: 56,
      imageClassName: 'size-14 object-contain',
      emojiClassName: 'flex size-14 items-center justify-center text-4xl leading-none',
    };

    const { rerender } = renderWithImageConfig(
      <CategoryIcon
        {...props}
        category={{
          imageUrl: 'https://utfs.io/f/broken.webp',
          isCustom: true,
          emoji: '🥤',
          name: 'Beverages',
        }}
      />
    );

    fireEvent.error(screen.getByRole('img', { name: 'Beverages' }));
    expect(screen.queryByRole('img')).toBeNull();

    rerender(
      <ImageConfigContext.Provider value={{ ...imageConfigDefault, ...nextConfig.images }}>
        <CategoryIcon
          {...props}
          category={{
            imageUrl: 'https://utfs.io/f/fixed.webp',
            isCustom: true,
            emoji: '🥤',
            name: 'Beverages',
          }}
        />
      </ImageConfigContext.Provider>
    );

    expect(screen.getByRole('img', { name: 'Beverages' })).toBeInTheDocument();
  });

  it('keeps category names readable in CategoryShowcase when an image errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json([
          {
            id: 'cat-drinks',
            name: 'Напитки',
            nameEn: 'Beverages',
            emoji: '📦',
            isCustom: true,
            imageUrl: 'https://utfs.io/f/missing-drinks.webp',
            order: 1,
          },
        ])
      )
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithIntl(
      <QueryClientProvider client={queryClient}>
        <ImageConfigContext.Provider value={{ ...imageConfigDefault, ...nextConfig.images }}>
          <CategoryShowcase />
        </ImageConfigContext.Provider>
      </QueryClientProvider>,
      { locale: 'en' }
    );

    const link = await screen.findByRole('link', { name: 'Beverages' });
    const img = link.querySelector('img');
    expect(img).not.toBeNull();

    fireEvent.error(img!);

    expect(link.querySelector('img')).toBeNull();
    expect(screen.getByTestId('category-icon-fallback')).toHaveTextContent('📦');
    expect(screen.getByRole('link', { name: 'Beverages' })).toBeVisible();
  });
});
