import type { Locale } from '@/i18n/config';
import spanishCatalog from '@/i18n/catalog-es.json';

export type LocalizedName = { name: string; nameEn?: string | null; nameEs?: string | null };

/** A name per language code: `ru` is the stored Russian name, `en` and `es` the other two. */
export type NamesByLocale = Partial<Record<string, string | null | undefined>>;

export type NamePair = {
  /** Shown large: the name in the interface language, or the first filled fallback. */
  primary: string;
  /** The language code `primary` is written in, for `lang` and hyphenation. */
  primaryLang: string;
  /** Shown small under `primary`: only outside English, when English is filled and differs. */
  secondary?: string;
};

const ENGLISH = 'en';
const SPANISH = 'es';
const BASE = 'ru';

/**
 * Every character `String.prototype.trim` removes, for the SQL that repeats `filled`: btrim takes a
 * list, and [:space:] is another set in every locale.
 */
export const TRIMMED_CHARACTERS =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a' +
  '\u2028\u2029\u202f\u205f\u3000\ufeff';

function filled(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

// Two products may share one name in a language (two Russian ones are both "Cream" in English), so a
// translation belongs to the exact Russian and English pair, never to one of the two names.
const pairKey = (ru: string, en: string) => JSON.stringify([ru, en]);
/** The shipped translations; `spanishName` is the only rule for choosing between them and the row. */
export const SPANISH_DICTIONARY: readonly { ru: string; en: string; es: string }[] = spanishCatalog;
const SPANISH_BY_PAIR: ReadonlyMap<string, string> = new Map(
  SPANISH_DICTIONARY.map(({ ru, en, es }) => [pairKey(ru, en), es])
);

/**
 * The Spanish name of a catalogue entity: the stored one, else the dictionary's for this exact
 * Russian and English pair, else none. Display and search both ask here, so that a name a person
 * sees is a name they can find.
 */
export function spanishName(names: NamesByLocale): string | undefined {
  const stored = filled(names[SPANISH]);
  if (stored) return stored;
  const ru = filled(names[BASE]);
  const en = filled(names[ENGLISH]);
  return ru && en ? SPANISH_BY_PAIR.get(pairKey(ru, en)) : undefined;
}

/**
 * The one display rule for catalogue names. The name in the interface language is big; without one,
 * Spanish shows the English name and every other language the Russian one. The English name is a
 * small line under it, and only when the interface is not English, English is filled and it differs
 * from the big name.
 */
export function namePair(names: NamesByLocale, locale: string): NamePair {
  const english = filled(names[ENGLISH]);
  const own = locale === SPANISH ? spanishName(names) : filled(names[locale]);
  if (!own && locale === SPANISH && english) return { primary: english, primaryLang: ENGLISH };

  const primary = own ?? filled(names[BASE]) ?? '';
  const primaryLang = own ? locale : BASE;
  if (locale === ENGLISH || !english || english === primary) return { primary, primaryLang };
  return { primary, primaryLang, secondary: english };
}

/** The names of a catalogue entity, as `namePair` takes them. */
export function namesOf({ name, nameEn, nameEs }: LocalizedName): NamesByLocale {
  return { [BASE]: name, [ENGLISH]: nameEn, ...(filled(nameEs) && { [SPANISH]: nameEs }) };
}

export function localizedNamePair(entity: LocalizedName, locale: Locale): NamePair {
  return namePair(namesOf(entity), locale);
}

/** The big name of `namePair`, for labels that show one name. */
export function localizedName(entity: LocalizedName, locale: Locale) {
  return localizedNamePair(entity, locale).primary;
}

/** The name of a product that is only proposed so far. */
export function draftName(
  draft: { nameRu: string; nameEn: string; nameEs?: string | null },
  locale: Locale
) {
  return localizedName({ name: draft.nameRu, nameEn: draft.nameEn, nameEs: draft.nameEs }, locale);
}
