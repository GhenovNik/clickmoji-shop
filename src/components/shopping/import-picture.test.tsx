import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { locales, type Locale } from '@/i18n/config';
import { messages } from '@/i18n/messages';
import { PictureTextError, readPictureText, type PictureFailure } from '@/lib/picture-text';
import { renderWithIntl } from '@/test/intl';
import ImportListModal from './ImportListModal';

// The import window around the reading of a picture (AGE-2096). The reading itself is faked: the
// test ends it, also after the window has stopped waiting for it.

vi.mock('@/lib/picture-text', async (original) => ({
  ...(await original<typeof import('@/lib/picture-text')>()),
  readPictureText: vi.fn(),
}));

type Reading = {
  language: Locale;
  signal: AbortSignal;
  resolve: (text: string) => void;
  reject: (reason: unknown) => void;
};
let readings: Reading[];
let network: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
const onClose = vi.fn();
const picture = new File(['x'], 'list.png', { type: 'image/png' });

beforeEach(() => {
  readings = [];
  onClose.mockReset();
  network = vi.fn(async () => Response.json([]));
  vi.stubGlobal('fetch', network);
  vi.mocked(readPictureText).mockImplementation(
    (_file, language, signal) =>
      new Promise((resolve, reject) => readings.push({ language, signal, resolve, reject }))
  );
});

function open(locale: Locale = 'ru') {
  const copy = messages[locale].lists.importModal;
  const client = new QueryClient();
  const modal = (props: { listId?: string; isOpen?: boolean }) => (
    <QueryClientProvider client={client}>
      <ImportListModal listId="list-1" isOpen onClose={onClose} {...props} />
    </QueryClientProvider>
  );
  const view = renderWithIntl(modal({}), { locale });
  const field = () => screen.getByLabelText<HTMLTextAreaElement>(copy.textLabel);
  return {
    copy,
    field,
    type: (value: string) => fireEvent.change(field(), { target: { value } }),
    choose: () =>
      fireEvent.change(document.querySelector('input[type="file"]')!, {
        target: { files: [picture] },
      }),
    button: (name: string) => screen.getByRole<HTMLButtonElement>('button', { name }),
    rerender: (props: { listId?: string; isOpen?: boolean }) => view.rerender(modal(props)),
    unmount: view.unmount,
  };
}

const imports = () => network.mock.calls.filter(([url]) => url === '/api/lists/import-text');

describe('a picture in the import window', () => {
  it('adds its text after the typed one, for the person to edit, and sends nothing', async () => {
    const { copy, type, choose, field, button } = open();
    type('Соль\n');
    choose();
    expect(screen.getByText(copy.pictureReading)).toBeTruthy();
    expect(button(copy.review).disabled).toBe(true);
    // Typing goes on while the picture is read.
    type('Соль\nПерец');
    fireEvent.submit(field().form!);
    await act(async () => readings[0].resolve('Молоко 2 л\nХлеб'));

    expect(field().value).toBe('Соль\nПерец\nМолоко 2 л\nХлеб');
    expect(screen.getByText(copy.pictureDone)).toBeTruthy();
    expect(button(copy.review).disabled).toBe(false);
    expect(imports()).toEqual([]);

    type('Молоко 3 л');
    fireEvent.click(button(copy.review));
    expect(imports()).toEqual([]);
    fireEvent.click(button(copy.import));
    await waitFor(() => expect(imports()).toHaveLength(1));
    expect(JSON.parse(String(imports()[0][1]?.body)).text).toBe('Молоко 3 л');
  });

  it('is read in the language of the interface unless the person chooses another', async () => {
    const { copy, choose, button } = open('es');
    choose();
    fireEvent.click(button(copy.pictureStop));
    fireEvent.change(screen.getByLabelText(copy.pictureLanguage), { target: { value: 'ru' } });
    choose();
    expect(readings.map(({ language }) => language)).toEqual(['es', 'ru']);
  });

  it('can be pasted, unless the clipboard has its text as well', async () => {
    const { field } = open();
    const paste = (text: string, files: File[]) =>
      fireEvent.paste(field(), { clipboardData: { files, getData: () => text } });
    // fireEvent returns false when the default action was prevented.
    expect(paste('Молоко', [])).toBe(true);
    expect(paste('Молоко', [picture])).toBe(true);
    expect(readings).toHaveLength(0);
    expect(paste('', [picture])).toBe(false);
    expect(readings).toHaveLength(1);
    paste('', [picture]);
    expect(readings).toHaveLength(1);
  });

  describe.each(locales)('in %s', (locale) => {
    it.each<PictureFailure>(['picture', 'recognizer', 'reading', 'empty'])(
      'explains the failure "%s", keeps the text and lets another picture be chosen',
      async (reason) => {
        const { copy, type, choose, field, button } = open(locale);
        type('1 kg');
        choose();
        await act(async () => readings[0].reject(new PictureTextError(reason)));
        const shown = screen.getByRole('alert').textContent;
        expect(shown).toBe(
          copy.pictureFailed[reason].replace('{megabytes}', '25').replace('{megapixels}', '65')
        );
        expect(field().value).toBe('1 kg');
        expect(button(copy.picture).disabled).toBe(false);

        choose();
        expect(screen.queryByRole('alert')).toBeNull();
        await act(async () => readings[1].resolve('Milk'));
        expect(field().value).toBe('1 kg\nMilk');
      }
    );

    it('has its own words for each failure', () => {
      const copy = messages[locale].lists.importModal.pictureFailed;
      expect(new Set(Object.values(copy)).size).toBe(4);
    });
  });
});

describe('stopping the reading of a picture', () => {
  type Window = ReturnType<typeof open>;
  const stops: Array<[string, (window: Window) => void]> = [
    ['the stop button', ({ button, copy }) => fireEvent.click(button(copy.pictureStop))],
    ['the cancel button', ({ button, copy }) => fireEvent.click(button(copy.cancel))],
    ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
    ['another list', ({ rerender }) => rerender({ listId: 'list-2' })],
    ['closing from outside', ({ rerender }) => rerender({ isOpen: false })],
    ['leaving the page', ({ unmount }) => unmount()],
  ];

  describe.each(stops)('by %s', (_name, stop) => {
    it.each([
      ['text', (reading: Reading) => reading.resolve('Поздний текст')],
      ['error', (reading: Reading) => reading.reject(new PictureTextError('recognizer'))],
    ])('frees the window at once and ignores a late %s', async (_kind, end) => {
      const view = open();
      view.type('Соль');
      view.choose();
      expect(readings[0].signal.aborted).toBe(false);
      stop(view);
      expect(readings[0].signal.aborted).toBe(true);
      const after = document.body.textContent;
      const value = document.querySelector('textarea')?.value;
      expect(after).not.toContain(view.copy.pictureReading);

      await act(async () => end(readings[0]));
      expect(document.body.textContent).toBe(after);
      expect(document.querySelector('textarea')?.value).toBe(value);
    });
  });

  it('lets the next picture be read, whatever the stopped one does', async () => {
    const { copy, choose, button, field } = open();
    choose();
    fireEvent.click(button(copy.pictureStop));
    choose();
    await act(async () => readings[0].resolve('Поздний текст'));
    expect(screen.getByText(copy.pictureReading)).toBeTruthy();
    await act(async () => readings[1].resolve('Молоко'));
    expect(field().value).toBe('Молоко');
  });
});
