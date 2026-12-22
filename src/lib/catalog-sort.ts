import { isLocale } from '@/i18n/config';
import { localizedName, type LocalizedName } from '@/lib/catalog-name';

// English and Spanish compare what the visitor sees; Russian and anything unrecognised keep the
// database order, which `orderBy: { name: 'asc' }` already provides, and return the same array.
export function sortByDisplayedName<T extends LocalizedName>(products: T[], locale: string): T[] {
  if (!isLocale(locale) || locale === 'ru') return products;
  const collator = new Intl.Collator(locale, { sensitivity: 'base' });
  return [...products].sort((a, b) =>
    collator.compare(localizedName(a, locale), localizedName(b, locale))
  );
}
