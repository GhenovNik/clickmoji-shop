import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { imageConfigDefault } from 'next/dist/shared/lib/image-config';
import { ImageConfigContext } from 'next/dist/shared/lib/image-config-context.shared-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nextConfig from '../../next.config';
import { messages } from '@/i18n/messages';
import { queryKeys } from '@/lib/query-keys';
import { resolveLocale, type Locale } from '@/i18n/config';

const { getLocaleMock, pushMock, refreshMock, updateSessionMock, useSessionMock } = vi.hoisted(
  () => ({
    getLocaleMock: vi.fn<() => Promise<Locale>>(async () => 'ru'),
    pushMock: vi.fn(),
    refreshMock: vi.fn(),
    updateSessionMock: vi.fn(async () => null),
    useSessionMock: vi.fn<
      () => {
        data: { user?: { id: string } } | null;
        status: string;
        update: () => Promise<null>;
      }
    >(),
  })
);

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, refresh: refreshMock }),
}));

const { requestSessionRefreshMock } = vi.hoisted(() => ({
  requestSessionRefreshMock: vi.fn(),
}));

vi.mock('@/components/Providers', () => ({
  useRequestSessionRefresh: () => requestSessionRefreshMock,
}));

vi.mock('next-auth/react', () => ({
  useSession: useSessionMock,
}));

vi.mock('next-intl/server', () => ({
  getLocale: getLocaleMock,
  getTranslations: async (namespace: keyof (typeof messages)['ru']) => {
    const locale = await getLocaleMock();
    return createTranslator({
      locale,
      messages: messages[locale],
      namespace,
    });
  },
}));

import Home from './page';

async function renderHome(locale: Locale) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <QueryClientProvider client={queryClient}>
        <ImageConfigContext.Provider value={{ ...imageConfigDefault, ...nextConfig.images }}>
          {await Home()}
        </ImageConfigContext.Provider>
      </QueryClientProvider>
    </NextIntlClientProvider>
  );
  return queryClient;
}

describe('Home landing page', () => {
  beforeEach(() => {
    getLocaleMock.mockReset();
    pushMock.mockReset();
    refreshMock.mockReset();
    requestSessionRefreshMock.mockReset();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json([]))
    );
    updateSessionMock.mockReset().mockResolvedValue(null);
    useSessionMock.mockReset().mockReturnValue({
      data: null,
      status: 'unauthenticated',
      update: updateSessionMock,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  for (const locale of ['ru', 'en'] as const) {
    it(`renders single Start CTA and 3 localized product UI screenshots in ${locale}`, async () => {
      getLocaleMock.mockResolvedValue(locale);
      await renderHome(locale);

      const startLabel = locale === 'ru' ? 'Начать' : 'Start';
      expect(screen.queryAllByRole('link')).toHaveLength(0);
      const startButton = screen.getByRole('button', { name: startLabel });
      expect(startButton).toBeInTheDocument();

      for (const oldText of [
        /Открыть каталог|Open catalog/i,
        /Мои списки|My lists/i,
        /История покупок|Purchase history/i,
        /Умные списки|Smart lists/i,
        /Избранное|Favorites/i,
      ]) {
        expect(screen.queryByText(oldText)).not.toBeInTheDocument();
      }

      const images = screen.getAllByRole('img');
      expect(images).toHaveLength(3);
      expect(images[0]).toHaveAttribute('loading', 'eager');
      expect(images[0]).toHaveAttribute('fetchpriority', 'high');
      expect(images[1]).toHaveAttribute('loading', 'lazy');
      expect(images[2]).toHaveAttribute('loading', 'lazy');

      const expectedKeys = ['cards', 'list', 'grid'] as const;
      expectedKeys.forEach((key, index) => {
        const expected = messages[locale].home.showcase[key];
        expect(images[index]).toHaveAttribute('alt', expected.alt);
        expect(screen.getByRole('heading', { name: expected.title })).toBeInTheDocument();
        expect(screen.getByText(expected.caption)).toBeInTheDocument();
      });
    });
  }

  it('creates a server guest session on Start click and navigates to categories', async () => {
    getLocaleMock.mockResolvedValue('en');
    const fetchMock = vi.fn(async (url: string) =>
      url === '/api/categories'
        ? Response.json([])
        : Response.json({ user: { id: 'guest-1', role: 'USER', isGuest: true } }, { status: 201 })
    );
    vi.stubGlobal('fetch', fetchMock);

    await renderHome('en');

    const startButton = screen.getByRole('button', { name: 'Start' });
    fireEvent.click(startButton);
    fireEvent.click(startButton);

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/categories'));
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/auth/guest')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/guest', { method: 'POST' });
    expect(requestSessionRefreshMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it('navigates directly to categories without calling /api/auth/guest when already signed in', async () => {
    getLocaleMock.mockResolvedValue('ru');
    useSessionMock.mockReturnValue({
      data: { user: { id: 'existing-user' } },
      status: 'authenticated',
      update: updateSessionMock,
    });
    const fetchMock = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', fetchMock);

    await renderHome('ru');

    fireEvent.click(screen.getByRole('button', { name: 'Начать' }));

    expect(pushMock).toHaveBeenCalledWith('/categories');
    expect(fetchMock).not.toHaveBeenCalledWith('/api/auth/guest', { method: 'POST' });
  });

  it('shows a localized alert and stays on / when guest session creation fails', async () => {
    getLocaleMock.mockResolvedValue('en');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/categories'
          ? Response.json([])
          : Response.json({ error: 'Too many attempts. Please try again later.' }, { status: 429 })
      )
    );

    await renderHome('en');

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Please try again later.'
    );
    expect(pushMock).not.toHaveBeenCalled();
  });

  it.each(['ru', 'en', 'es-ES'])('shows live category pictures on / for %s', async (language) => {
    const locale = resolveLocale(undefined, language);
    const categories = Array.from({ length: 19 }, (_, index) => ({
      id: `category-${index}`,
      name: `Раздел ${index}`,
      nameEn: `Category ${index}`,
      emoji: '📦',
      isCustom: true,
      imageUrl: `https://utfs.io/f/image-${index}.webp`,
    }));
    getLocaleMock.mockResolvedValue(locale);
    const fetchMock = vi.fn(async () =>
      Response.json([
        ...categories,
        { ...categories[0], id: 'fallback', name: 'Символ', nameEn: 'Emoji', isCustom: false },
      ])
    );
    vi.stubGlobal('fetch', fetchMock);

    await renderHome(locale);

    const links = await screen.findAllByRole('link');
    expect(links).toHaveLength(20);
    categories.forEach((category, index) => {
      expect(links[index]).toHaveAccessibleName(locale === 'ru' ? category.name : category.nameEn);
      expect(links[index]).toHaveAttribute('href', `/categories/${category.id}/products`);
      const image = links[index].querySelector('img');
      expect(image).toHaveAttribute('loading', 'lazy');
      const imageUrl = new URL(image!.src).searchParams.get('url');
      expect(imageUrl).toBe(category.imageUrl);
    });
    // A category without its own picture shows the neutral tile with an icon, not its emoji.
    expect(links[19]).not.toHaveTextContent('📦');
    expect(
      within(links[19]).getByTestId('category-icon-fallback').querySelector('svg')
    ).not.toBeNull();
    expect(links[19].querySelector('img')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith('/api/categories');
    const lastScreenshot = screen.getByTestId('landing-screen-grid');
    expect(
      lastScreenshot.compareDocumentPosition(links[0]) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('keeps the landing CTA and screenshots usable when the category API fails', async () => {
    getLocaleMock.mockResolvedValue('en');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'offline' }, { status: 500 }))
    );

    const queryClient = await renderHome('en');

    await waitFor(() =>
      expect(queryClient.getQueryState(queryKeys.categories())?.status).toBe('error')
    );
    expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
    expect(screen.getAllByRole('img')).toHaveLength(3);
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it('ships all RU and EN landing screenshot assets and uses next/image without raw img tags', () => {
    for (const locale of ['ru', 'en'] as const) {
      for (const file of ['product-cards.webp', 'shopping-list.webp', 'shopping-grid.webp']) {
        const fullPath = path.join(process.cwd(), 'src/assets/landing', locale, file);
        expect(existsSync(fullPath), fullPath).toBe(true);
      }
    }

    const showcaseSource = readFileSync(
      path.join(process.cwd(), 'src/components/landing/ProductShowcase.tsx'),
      'utf8'
    );
    expect(showcaseSource).toContain("from 'next/image'");
    expect(showcaseSource).not.toContain('<img');
    expect(nextConfig.images?.formats).toEqual(['image/avif', 'image/webp']);
  });
});
