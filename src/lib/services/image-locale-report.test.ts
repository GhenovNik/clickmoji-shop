import { expect, it } from 'vitest';
import { imageLocaleReport } from './image-locale-report';

it('counts the picture actually selected, including dictionary keys that share a primary URL', () => {
  const report = imageLocaleReport([
    {
      id: 'almond',
      name: 'Миндальное молоко',
      nameEn: 'Almond milk',
      isCustom: true,
      imageUrl: '/almond.webp',
      imageTextLocale: 'en',
    },
    { id: 'missing', name: 'Чай', nameEn: 'Tea', isCustom: false, imageUrl: null },
    {
      id: 'unknown',
      name: 'Кофе',
      nameEn: 'Coffee',
      isCustom: true,
      imageUrl: '/coffee.webp',
      imageTextLocale: '',
    },
    {
      id: 'none',
      name: 'Груша',
      nameEn: 'Pear',
      isCustom: true,
      imageUrl: '/pear.webp',
      imageTextLocale: 'none',
    },
    {
      id: 'translated',
      name: 'Кефир',
      nameEn: 'Kefir',
      isCustom: true,
      imageUrl: '/kefir.webp',
      imageTextLocale: null,
      localizedImages: { ru: '/kefir.webp', en: '/en.webp', es: '/es.webp' },
    },
  ]);
  expect(report.rows.map(({ language, id, reason }) => [language, id, reason])).toEqual([
    ['ru', 'almond', 'foreign-text'],
    ['ru', 'missing', 'missing-image'],
    ['ru', 'unknown', 'unlabelled'],
    ['en', 'missing', 'missing-image'],
    ['en', 'unknown', 'unlabelled'],
    ['es', 'almond', 'foreign-text'],
    ['es', 'missing', 'missing-image'],
    ['es', 'unknown', 'unlabelled'],
  ]);
  expect(report.totals).toEqual([
    { language: 'ru', 'foreign-text': 1, 'missing-image': 1, unlabelled: 1 },
    { language: 'en', 'foreign-text': 0, 'missing-image': 1, unlabelled: 1 },
    { language: 'es', 'foreign-text': 1, 'missing-image': 1, unlabelled: 1 },
  ]);
  expect(report.unlabelled.map(({ id }) => id)).toEqual(['unknown', 'translated']);
});

it('reports an emoji-only product according to how the storefront renders it', () => {
  const report = imageLocaleReport([
    {
      id: 'emoji',
      name: 'Чай',
      nameEn: 'Tea',
      isCustom: false,
      imageUrl: '/stored.webp',
      imageTextLocale: 'none',
    },
  ]);
  expect(report.rows.map(({ reason }) => reason)).toEqual([
    'missing-image',
    'missing-image',
    'missing-image',
  ]);
});
