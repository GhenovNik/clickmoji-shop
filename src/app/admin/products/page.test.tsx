import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/test/intl';
import AdminProductsPage from './page';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

const category = { id: 'c1', name: 'Фрукты', emoji: '🍎', isCustom: false, imageUrl: null };
const products = [
  ['apple', 'Яблоко', 'Apple', 'Антоновка'],
  ['pear', 'Груша', 'Pear', 'Конференция'],
  ['plum', 'Слива', 'Plum', 'Ренклод'],
].map(([id, name, nameEn, variant], index) => ({
  id,
  name,
  nameEn,
  emoji: '🍎',
  isCustom: false,
  imageUrl: null,
  categoryId: category.id,
  category,
  updatedAt: `2026-12-0${index + 1}T00:00:00.000Z`,
  variants: [{ id: `${id}-variant`, name: variant, nameEn: variant, emoji: '🍎' }],
}));
const [apple, pear, plum] = products as [
  (typeof products)[number],
  (typeof products)[number],
  (typeof products)[number],
];

function renderPage() {
  const edits = vi.fn<(url: string, body: unknown) => Promise<Response>>(async (url) =>
    Response.json({ id: url.split('/').at(-1) })
  );
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT' || init?.method === 'DELETE') {
        return edits(url, init.body ? JSON.parse(String(init.body)) : null);
      }
      switch (url) {
        case '/api/products':
          return Response.json(products);
        case '/api/categories':
          return Response.json([category]);
        case '/api/admin/products/pending-emoji':
          return Response.json({ products: [apple, pear], available: false, previews: {} });
        default:
          throw new Error(`Unexpected request: ${url}`);
      }
    })
  );
  renderWithIntl(
    <QueryClientProvider client={new QueryClient()}>
      <AdminProductsPage />
    </QueryClientProvider>
  );
  return { edits, confirm };
}

const pendingEdit = async (product: typeof apple) => {
  const row = within(screen.getByRole('region', { name: 'Ждут картинку' }));
  const name = await row.findByText(product.name);
  return within(name.parentElement!).getByRole('button');
};

const tableEdit = async (product: typeof apple) => {
  const row = await screen.findByRole('row', { name: new RegExp(product.name) });
  return within(row).getByRole('button', { name: 'Редактировать' });
};

beforeEach(() => {
  vi.stubGlobal('scrollTo', vi.fn());
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('switching product records on the admin catalog page', () => {
  it.each(['save', 'delete'])('shows the server refusal on %s', async (action) => {
    const { edits, confirm } = renderPage();
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = 'Эту запись используют в списке.';
    edits.mockResolvedValueOnce(Response.json({ error }, { status: 409 }));
    if (action === 'save') {
      fireEvent.click(await tableEdit(plum));
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    } else {
      confirm.mockReturnValue(true);
      const row = await screen.findByRole('row', { name: new RegExp(plum.name) });
      fireEvent.click(within(row).getByRole('button', { name: 'Удалить' }));
    }
    await waitFor(() => expect(alert).toHaveBeenCalledWith(error));
  });

  it.each([false, true])(
    'uses the second pending product snapshot when the main image changed: %s',
    async (changesImage) => {
      const { edits } = renderPage();
      fireEvent.click(await pendingEdit(apple));
      fireEvent.click(await pendingEdit(pear));
      if (changesImage) {
        fireEvent.click(screen.getByRole('checkbox', { name: 'Кастомное изображение' }));
      }
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить изменения' }));

      await waitFor(() => expect(edits).toHaveBeenCalledTimes(1));
      expect(edits).toHaveBeenCalledWith(
        '/api/products/pear',
        expect.objectContaining({
          name: pear.name,
          nameEn: pear.nameEn,
          variants: pear.variants,
          ...(changesImage && {
            mainImageBaseline: expect.objectContaining({ updatedAt: pear.updatedAt }),
          }),
        })
      );
      if (!changesImage) expect(edits.mock.calls[0][1]).not.toHaveProperty('mainImageBaseline');
    }
  );

  it('keeps a dirty ordinary-list draft until the operator confirms switching to a pending product', async () => {
    const { edits, confirm } = renderPage();
    fireEvent.click(await tableEdit(plum));
    fireEvent.change(screen.getByDisplayValue(plum.name), { target: { value: 'Черновик сливы' } });
    fireEvent.click(await pendingEdit(apple));

    expect(confirm).toHaveBeenCalledExactlyOnceWith('Сбросить несохранённые изменения товара?');
    expect(screen.getByDisplayValue('Черновик сливы')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Название (RU)')).toHaveValue(plum.variants[0].name);
    expect(edits).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(await pendingEdit(apple));
    expect(screen.queryByDisplayValue('Черновик сливы')).toBeNull();
    expect(screen.getByDisplayValue(apple.name)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(edits).toHaveBeenCalledTimes(1));
    expect(edits).toHaveBeenCalledWith(
      '/api/products/apple',
      expect.objectContaining({
        name: apple.name,
        variants: apple.variants,
      })
    );
  });

  it('keeps the active draft when a save is in flight and then fails', async () => {
    const { edits, confirm } = renderPage();
    const save = Promise.withResolvers<Response>();
    edits.mockReturnValueOnce(save.promise);
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fireEvent.click(await pendingEdit(apple));
    fireEvent.change(screen.getByDisplayValue(apple.name), {
      target: { value: 'Черновик яблока' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(edits).toHaveBeenCalledTimes(1));

    fireEvent.click(await pendingEdit(pear));
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Черновик яблока')).toBeInTheDocument();

    save.resolve(Response.json({}, { status: 409 }));
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    fireEvent.click(await pendingEdit(pear));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue('Черновик яблока')).toBeInTheDocument();
    expect(edits).toHaveBeenCalledTimes(1);
  });
});
