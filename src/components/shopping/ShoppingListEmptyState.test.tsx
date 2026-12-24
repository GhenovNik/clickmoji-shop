import { expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithIntl } from '@/test/intl';
import ShoppingListEmptyState from './ShoppingListEmptyState';

const title = (listName: string, locale: 'ru' | 'en' | 'es') => {
  renderWithIntl(<ShoppingListEmptyState listName={listName} onImport={() => {}} />, { locale });
  return screen.getByRole('heading').textContent;
};

// The predicate agrees with the word "list", never with the name, which may be plural or feminine.
it.each([
  ['ru', 'Праздники', 'Список «Праздники» пуст'],
  ['en', 'Holidays', 'The list “Holidays” is empty'],
  ['es', 'Fiestas', 'La lista «Fiestas» está vacía'],
] as const)('the title of an empty list needs no agreement with its name (%s)', (...row) => {
  const [locale, name, expected] = row;
  expect(title(name, locale)).toBe(expected);
});

it('shortens an old name without a limit so that it does not fill the screen', () => {
  const text = title('я'.repeat(501), 'ru')!;
  expect(text).toMatch(/^Список «я+…» пуст$/);
  expect(text.length).toBeLessThan(120);
});
