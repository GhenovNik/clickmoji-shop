import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { locales, resolveLocale, type Locale } from './config';
import { messages } from './messages';

type Tree = { [key: string]: string | Tree };

function leaves(tree: Tree, prefix = ''): Map<string, string> {
  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') result.set(path, value);
    else for (const [k, v] of leaves(value, path)) result.set(k, v);
  }
  return result;
}

// ICU arguments ({count}, {name}) a message expects; plural/select keywords are not arguments.
function argumentsOf(message: string) {
  return [...message.matchAll(/\{\s*([a-zA-Z0-9_]+)\s*(?:[,}])/g)].map((m) => m[1]).sort();
}

describe('dictionaries', () => {
  const trees = messages as unknown as Record<Locale, Tree>;
  const ru = leaves(trees.ru);

  // Every namespace a shopper reads; administration is Russian for everybody.
  const shopperNamespaces = Object.keys(trees.ru).filter((namespace) => namespace !== 'admin');

  describe.each(['en', 'es'] as const)('%s', (locale) => {
    it('has the namespaces of Russian', () => {
      expect(Object.keys(trees[locale]).sort()).toEqual(Object.keys(trees.ru).sort());
    });

    it.each(shopperNamespaces)(
      'has the same keys and arguments as Russian in "%s"',
      (namespace) => {
        const expected = leaves(trees.ru[namespace] as Tree);
        const actual = leaves(trees[locale][namespace] as Tree);
        expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
        for (const [key, value] of expected) {
          expect(argumentsOf(actual.get(key)!), `${namespace}.${key}`).toEqual(argumentsOf(value));
        }
      }
    );

    it('formats every message', () => {
      // The numbers cover both plural forms; any other argument may be text.
      for (const count of [1, 5]) {
        const problems: string[] = [];
        const t = createTranslator({
          locale,
          messages: messages[locale],
          onError: (error) => problems.push(error.message),
        }) as unknown as { markup: (key: string, values: object) => string };
        for (const [key, value] of leaves(trees[locale])) {
          const names = argumentsOf(value);
          const tags = [...value.matchAll(/<(\w+)>/g)].map(([, tag]) => tag);
          t.markup(key, {
            ...Object.fromEntries(names.map((name) => [name, count])),
            ...Object.fromEntries(tags.map((tag) => [tag, (chunks: string) => chunks])),
          });
        }
        expect(problems).toEqual([]);
      }
    });

    it('is free of Cyrillic, except language names', () => {
      for (const [key, value] of leaves(trees[locale])) {
        if (key.startsWith('common.languageNames')) continue;
        if (locale === 'es' && key.startsWith('admin.')) continue;
        expect(/[А-Яа-яЁё]/.test(value), `${key}: ${value}`).toBe(false);
      }
    });
  });

  it('keep the same keys and arguments in the Russian and English administration', () => {
    const en = leaves(trees.en.admin as Tree);
    const admin = leaves(trees.ru.admin as Tree);
    expect([...en.keys()].sort()).toEqual([...admin.keys()].sort());
    for (const [key, value] of admin) {
      expect(argumentsOf(en.get(key)!), key).toEqual(argumentsOf(value));
    }
  });

  it('show the Russian administration in Spanish too', () => {
    expect(messages.es.admin).toBe(messages.ru.admin);
  });

  it('have no empty messages', () => {
    for (const locale of locales) {
      for (const [key, value] of leaves(trees[locale])) expect(value.trim(), key).not.toBe('');
    }
  });

  it('are not English left in Spanish', () => {
    const en = leaves(trees.en);
    // Names, symbols and words spelled the same in both languages.
    const same = [...leaves(trees.es)]
      .filter(([key, value]) => en.get(key) === value && /\p{L}{3}/u.test(value))
      .map(([key]) => key);
    expect(same.sort()).toEqual([
      'account.profile.signInMethodGoogle',
      'common.error',
      'common.languageNames.en',
      'common.languageNames.es',
      'common.languageNames.ru',
      'legal.footer.brand',
      'legal.privacy.subtitle',
      'legal.terms.subtitle',
    ]);
    expect(ru.size).toBe(en.size);
  });
});

describe('resolveLocale', () => {
  it('keeps a saved choice', () => {
    expect(resolveLocale('ru', 'en-US,en;q=0.9')).toBe('ru');
  });

  it('takes the first supported browser language by weight', () => {
    expect(resolveLocale(undefined, 'de-DE,de;q=0.9,ru;q=0.8,en;q=0.5')).toBe('ru');
    expect(resolveLocale(undefined, 'ru-RU')).toBe('ru');
  });

  it('keeps a saved Spanish choice and takes Spanish from the browser by weight (AGE-2095)', () => {
    expect(resolveLocale('es', 'ru-RU')).toBe('es');
    expect(resolveLocale(undefined, 'es-MX')).toBe('es');
    expect(resolveLocale(undefined, 'de, es-ES;q=0.9, en;q=0.5')).toBe('es');
    expect(resolveLocale(undefined, 'es;q=0.4, en;q=0.5')).toBe('en');
    expect(resolveLocale(undefined, 'es;q=0, en')).toBe('en');
    expect(resolveLocale('en', 'es-ES')).toBe('en');
  });

  it('falls back to English for an unknown cookie or language', () => {
    expect(resolveLocale('fr', 'de-DE')).toBe('en');
    expect(resolveLocale(undefined, null)).toBe('en');
  });
});
