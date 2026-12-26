import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/test/intl';
import { aiBusyResponse, aiUsedUpResponse } from '@/lib/ai-refusal';
import { PendingEmojiActions } from './PendingEmojiActions';

afterEach(() => vi.unstubAllGlobals());

it('dispatches only on the explicit Generate button, then offers a distinct save', async () => {
  const imageUrl = 'https://utfs.io/f/generated-image-test.webp';
  const fetchResponse = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ imageUrl })
  );
  vi.stubGlobal('fetch', fetchResponse);
  const onSaved = vi.fn();
  renderWithIntl(
    <PendingEmojiActions
      productId="cream"
      name="Cream"
      offer={{ available: true, scope: 'scope', reason: null }}
      onSaved={onSaved}
    />,
    { locale: 'en' }
  );
  fireEvent.click(screen.getByRole('checkbox', { name: 'Branded product' }));
  expect(fetchResponse).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
  expect(await screen.findByRole('img', { name: 'Cream' })).toBeInTheDocument();
  expect(fetchResponse.mock.calls.map(([, options]) => options.method)).toEqual(['POST']);
  expect(JSON.parse(String(fetchResponse.mock.calls[0][1].body))).toMatchObject({ branded: true });
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save image' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(fetchResponse.mock.calls.map(([, options]) => options.method)).toEqual(['POST', 'PUT']);
});

it.each([
  ['ru', 'Сгенерировать', /Генерация картинок сейчас недоступна/],
  ['en', 'Generate', /Picture generation is not available/],
] as const)(
  'shows a localized unavailable reason without dispatch (%s)',
  (locale, label, reason) => {
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    renderWithIntl(
      <PendingEmojiActions
        productId="cream"
        name="Cream"
        offer={{ available: false, scope: 'scope', reason: 'provider' }}
      />,
      { locale }
    );
    const button = screen.getByRole('button', { name: label });
    expect(button).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
    fireEvent.click(button);
    expect(network).not.toHaveBeenCalled();
  }
);

it.each([
  ['ru', 'Сгенерировать', 'busy'],
  ['en', 'Generate', 'busy'],
  ['es', 'Generar', 'busy'],
  ['ru', 'Сгенерировать', 'used up'],
  ['en', 'Generate', 'used up'],
  ['es', 'Generar', 'used up'],
] as const)(
  'AC-2 AC-4 shows the answer of the server in %s, and «%s» stays usable: %s',
  async (locale, label, answer) => {
    const refusal =
      answer === 'busy'
        ? aiBusyResponse(locale)
        : aiUsedUpResponse(locale, 'ai_month_used_up', Date.UTC(2027, 0, 1));
    const { error } = await refusal.clone().json();
    const network = vi.fn(async () => refusal.clone());
    vi.stubGlobal('fetch', network);
    renderWithIntl(
      <PendingEmojiActions
        productId="cream"
        name="Cream"
        offer={{ available: true, scope: 'scope', reason: null }}
      />,
      { locale }
    );
    const button = screen.getByRole('button', { name: label });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent(error);
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(network).toHaveBeenCalledTimes(2));
  }
);
