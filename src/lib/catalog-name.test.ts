import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as catalogName from './catalog-name';
import {
  localizedName,
  localizedNamePair,
  namePair,
  namesOf,
  SPANISH_DICTIONARY,
  spanishName,
} from './catalog-name';
import { frozenDictionary } from './services/testdata/former-spanish-names';

describe('localizedName', () => {
  it('shows the English name in the English UI', () => {
    expect(localizedName({ name: 'Кабачок', nameEn: 'Zucchini' }, 'en')).toBe('Zucchini');
  });

  it('shows the Russian name in the Russian UI', () => {
    expect(localizedName({ name: 'Кабачок', nameEn: 'Zucchini' }, 'ru')).toBe('Кабачок');
  });

  it('falls back to the Russian name when English is missing or blank', () => {
    expect(localizedName({ name: 'Кабачок', nameEn: '  ' }, 'en')).toBe('Кабачок');
    expect(localizedName({ name: 'Кабачок' }, 'en')).toBe('Кабачок');
  });
});

describe('localizedNamePair for the catalogue', () => {
  const zucchini = { name: 'Кабачок', nameEn: 'Zucchini' };

  it('in Russian: the Russian name big, the English one small under it', () => {
    expect(localizedNamePair(zucchini, 'ru')).toEqual({
      primary: 'Кабачок',
      primaryLang: 'ru',
      secondary: 'Zucchini',
    });
  });

  it('in English: the English name only, no small line', () => {
    expect(localizedNamePair(zucchini, 'en')).toEqual({
      primary: 'Zucchini',
      primaryLang: 'en',
      secondary: undefined,
    });
  });

  it('in English without an English name: the Russian name, no small line', () => {
    expect(localizedNamePair({ name: 'Кабачок', nameEn: null }, 'en')).toEqual({
      primary: 'Кабачок',
      primaryLang: 'ru',
      secondary: undefined,
    });
  });

  it('draws no small line in Russian when English is blank or equals the Russian name', () => {
    expect(localizedNamePair({ name: 'Кабачок', nameEn: '  ' }, 'ru').secondary).toBeUndefined();
    expect(localizedNamePair({ name: 'Кабачок' }, 'ru').secondary).toBeUndefined();
    expect(
      localizedNamePair({ name: 'Ketchup', nameEn: ' Ketchup ' }, 'ru').secondary
    ).toBeUndefined();
  });

  it('builds the name map from an entity with Russian and English names', () => {
    expect(namesOf({ name: 'Кабачок', nameEn: 'Zucchini' })).toEqual({
      ru: 'Кабачок',
      en: 'Zucchini',
    });
  });
});

// The rule is about the interface language, not about Russian or English: a made-up language
// with its own name shows that name big and the English name small, with no Russian anywhere.
describe('namePair with an invented language', () => {
  const names = { ru: 'Кабачок', en: 'Zucchini', zz: 'Zuqqini' };

  it('shows the invented name big and the English name small', () => {
    expect(namePair(names, 'zz')).toEqual({
      primary: 'Zuqqini',
      primaryLang: 'zz',
      secondary: 'Zucchini',
    });
  });

  it('shows the Russian name big when the invented language has no name yet', () => {
    expect(namePair({ ru: 'Кабачок', en: 'Zucchini' }, 'zz')).toEqual({
      primary: 'Кабачок',
      primaryLang: 'ru',
      secondary: 'Zucchini',
    });
  });

  it('draws no small line when the invented name equals the English one', () => {
    expect(namePair({ ru: 'Кабачок', en: 'Zucchini', zz: 'Zucchini' }, 'zz')).toEqual({
      primary: 'Zucchini',
      primaryLang: 'zz',
      secondary: undefined,
    });
  });

  it('never draws a small line in the English UI', () => {
    expect(namePair(names, 'en').secondary).toBeUndefined();
  });
});

describe('Spanish names (AGE-2095, FR-5)', () => {
  const milk = { name: 'Молоко', nameEn: 'Milk' };
  const unknown = { name: 'Тархун', nameEn: 'Tarragon' };

  it('takes the stored name before the dictionary and leaves the other languages alone', () => {
    const product = { ...milk, nameEs: ' Leche fresca ' };
    expect(localizedNamePair(product, 'es')).toEqual({
      primary: 'Leche fresca',
      primaryLang: 'es',
      secondary: 'Milk',
    });
    expect(localizedName(product, 'en')).toBe('Milk');
    expect(localizedNamePair(product, 'ru')).toEqual(localizedNamePair(milk, 'ru'));
  });

  it.each([undefined, null, '', ' \n\t '])(
    'takes the dictionary when the column is %j',
    (nameEs) => {
      expect(localizedNamePair({ ...milk, nameEs }, 'es')).toEqual({
        primary: 'Leche',
        primaryLang: 'es',
        secondary: 'Milk',
      });
    }
  );

  it.each([undefined, null, '', '  '])(
    'shows English once, marked as English, for an unknown pair and a column of %j',
    (nameEs) => {
      expect(localizedNamePair({ ...unknown, nameEs }, 'es')).toEqual({
        primary: 'Tarragon',
        primaryLang: 'en',
      });
      expect(spanishName(namesOf({ ...unknown, nameEs }))).toBeUndefined();
    }
  );

  it.each([undefined, null, '', '  '])('shows Russian when English is %j too', (nameEn) => {
    expect(localizedNamePair({ name: 'Тархун', nameEn, nameEs: null }, 'es')).toEqual({
      primary: 'Тархун',
      primaryLang: 'ru',
    });
  });

  it('belongs to the exact pair: one English name may have two Spanish ones', () => {
    expect(localizedName({ name: 'Крем', nameEn: 'Cream' }, 'es')).toBe('Crema');
    expect(localizedName({ name: 'Сливки', nameEn: 'Cream' }, 'es')).toBe('Crema de leche');
    expect(localizedName({ name: 'Тархун', nameEn: 'Cream' }, 'es')).toBe('Cream');
    expect(localizedName({ name: 'Крем', nameEn: 'Tarragon' }, 'es')).toBe('Tarragon');
  });
});

describe('the Spanish dictionary', () => {
  const named = (item: { name: string; nameEn: string }, where: string) =>
    expect(localizedNamePair(item, 'es').primaryLang, `${where}: ${item.name}`).toBe('es');

  it('has one filled translation per pair, without spaces around it', () => {
    expect(SPANISH_DICTIONARY).toHaveLength(1114);
    const keys = SPANISH_DICTIONARY.map(({ ru, en }) => JSON.stringify([ru, en]));
    expect(new Set(keys).size).toBe(keys.length);
    for (const row of SPANISH_DICTIONARY) {
      for (const value of [row.ru, row.en, row.es]) {
        expect(value, JSON.stringify(row)).toBe(value.trim());
        expect(value).not.toBe('');
      }
      expect(/[А-Яа-яЁё]/.test(row.es), row.es).toBe(false);
    }
  });

  it('covers every category and product of the starter catalogue', () => {
    const seed = readFileSync('prisma/seed.ts', 'utf8');
    const pairs = [...seed.matchAll(/name: '([^']+)',\s*nameEn: '([^']+)'/g)];
    expect(pairs.length).toBeGreaterThan(100);
    for (const [, name, nameEn] of pairs) named({ name, nameEn }, 'seed');
  });

  it('covers every category and product of the tracked public snapshots', () => {
    const root = 'docs/emoji-batches';
    const files = readdirSync(root).filter((name) => /^catalog-snapshot-.*\.json$/.test(name));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const { categories } = JSON.parse(readFileSync(`${root}/${file}`, 'utf8'));
      for (const category of categories) {
        for (const item of [category, ...category.products]) named(item, file);
      }
    }
  });

  it('covers the products of the public image batches and their queue', () => {
    for (const file of ['manifest.json', 'queue-manifest.json']) {
      const batches = JSON.parse(readFileSync(`docs/emoji-batches/${file}`, 'utf8'));
      for (const { batch, cells } of batches) for (const cell of cells) named(cell, batch);
    }
  });
});

describe('the dictionary of the Spanish of Spain (AGE-2095)', () => {
  it('keeps every pair in its place', () => {
    const pairs = (rows: readonly { ru: string; en: string }[]) =>
      rows.map(({ ru, en }) => [ru, en]);
    const frozen = frozenDictionary();
    expect(frozen).toHaveLength(516);
    expect(pairs(SPANISH_DICTIONARY.slice(0, 516))).toEqual(pairs(frozen));
  });
});

describe('TRIMMED_CHARACTERS', () => {
  it('is exactly the set String.prototype.trim removes, over U+0000 to U+FFFF', () => {
    const codes = Array.from({ length: 0x10000 }, (_, code) => code);
    const hex = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
    const trimmed = codes.filter((code) => String.fromCharCode(code).trim() === '').map(hex);
    // Read through the namespace, so a missing constant fails here and not at import.
    const listed = [...(catalogName.TRIMMED_CHARACTERS ?? '')].map((one) => one.charCodeAt(0));
    expect(listed.sort((a, b) => a - b).map(hex)).toEqual(trimmed);
  });
});
