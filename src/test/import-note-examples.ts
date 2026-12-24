type Names = Record<'ru' | 'en' | 'es', string>;
/**
 * The examples of the reviews of AGE-2096 (FR-9, AC-11). Every note is written by hand from the text
 * of the requirement; nothing here is computed, so a mistake of the import cannot repeat itself.
 */
export type NoteExample = {
  language: 'ru' | 'en' | 'es';
  text: string;
  names: Names;
  /** The same quantity as a variant of a product without one. */
  variant?: { product: Names; variant: Names };
  note: string | null;
};

const milk: Names = { ru: 'Молоко', en: 'Milk', es: 'Leche' };
const salt: Names = { ru: 'Соль', en: 'Salt', es: 'Sal' };
const same = (name: string): Names => ({ ru: name, en: name, es: name });

/** The review of 708dfca: a quantity in the name of one language only, partly or in words. */
export const ONE_LANGUAGE: NoteExample[] = [
  {
    language: 'en',
    text: 'Milk about 2 l',
    names: { ru: 'Молоко 2 l', en: 'Milk about 2 l', es: 'Leche 2 l' },
    variant: { product: milk, variant: { ru: '2 l', en: 'about 2 l', es: '2 l' } },
    note: 'Milk about 2 l',
  },
  {
    language: 'en',
    text: 'Milk ~2 l',
    names: { ru: 'Молоко 2 l', en: 'Milk ~2 l', es: 'Leche 2 l' },
    variant: { product: milk, variant: { ru: '2 l', en: '~2 l', es: '2 l' } },
    note: 'Milk ~2 l',
  },
  {
    language: 'ru',
    text: 'Соль 2 ст л',
    names: { ru: 'Соль 2 ст л', en: 'Salt 2 ст', es: 'Sal 2 ст' },
    variant: { product: salt, variant: { ru: '2 ст л', en: '2 ст', es: '2 ст' } },
    note: 'Соль 2 ст л',
  },
  {
    language: 'ru',
    text: 'Соль 2 ст. л.',
    names: { ru: 'Соль 2 ст. л.', en: 'Salt 2 ст.', es: 'Sal 2 ст.' },
    variant: { product: salt, variant: { ru: '2 ст. л.', en: '2 ст.', es: '2 ст.' } },
    note: 'Соль 2 ст. л.',
  },
  {
    language: 'en',
    text: 'Milk half a cup',
    names: { ru: 'Молоко', en: 'Milk half a cup', es: 'Leche' },
    variant: { product: milk, variant: { ru: 'Стакан', en: 'half a cup', es: 'Vaso' } },
    note: 'half a cup',
  },
  {
    language: 'en',
    text: 'Pinch of salt',
    names: { ru: 'Соль', en: 'Pinch of salt', es: 'Sal' },
    variant: { product: salt, variant: { ru: 'Мелкая', en: 'Pinch', es: 'Fina' } },
    note: 'Pinch',
  },
  {
    language: 'ru',
    text: 'Молоко полстакана',
    names: { ru: 'Молоко полстакана', en: 'Milk', es: 'Leche' },
    variant: { product: milk, variant: { ru: 'полстакана', en: 'Glass', es: 'Vaso' } },
    note: 'полстакана',
  },
  {
    language: 'es',
    text: 'Leche media taza',
    names: { ru: 'Молоко', en: 'Milk', es: 'Leche media taza' },
    variant: { product: milk, variant: { ru: 'Стакан', en: 'Glass', es: 'media taza' } },
    note: 'media taza',
  },
];

/** The reviews of 1ccc625 and d05041e: another order, groups of thousands, other units. */
export const EARLIER: NoteExample[] = [
  {
    language: 'ru',
    text: 'Молоко 1 200 мл',
    names: { ru: 'Молоко 1', en: 'Milk 1', es: 'Leche 1' },
    variant: { product: milk, variant: same('1') },
    note: 'Молоко 1 200 мл',
  },
  {
    language: 'en',
    text: 'Milk 1 200 ml',
    names: { ru: 'Молоко 1', en: 'Milk 1', es: 'Leche 1' },
    variant: { product: milk, variant: same('1') },
    note: 'Milk 1 200 ml',
  },
  {
    language: 'es',
    text: 'Leche 1 200 ml',
    names: { ru: 'Молоко 1', en: 'Milk 1', es: 'Leche 1' },
    variant: { product: milk, variant: same('1') },
    note: 'Leche 1 200 ml',
  },
  {
    language: 'en',
    text: 'Milk 1 250 ml',
    names: { ru: 'Молоко 1', en: 'Milk 1', es: 'Leche 1' },
    variant: { product: milk, variant: same('1') },
    note: 'Milk 1 250 ml',
  },
  {
    language: 'es',
    text: 'Leche 2 345 ml',
    names: { ru: 'Молоко 2', en: 'Milk 2', es: 'Leche 2' },
    variant: { product: milk, variant: same('2') },
    note: 'Leche 2 345 ml',
  },
  {
    language: 'ru',
    text: 'Молоко 7 901 234 мл',
    names: { ru: 'Молоко 7', en: 'Milk 7', es: 'Leche 7' },
    variant: { product: milk, variant: same('7') },
    note: 'Молоко 7 901 234 мл',
  },
  {
    language: 'en',
    text: 'Milk 7 901 234 ml',
    names: { ru: 'Молоко 7', en: 'Milk 7', es: 'Leche 7' },
    variant: { product: milk, variant: same('7') },
    note: 'Milk 7 901 234 ml',
  },
  {
    language: 'es',
    text: 'Leche 7 901 234 ml',
    names: { ru: 'Молоко 7', en: 'Milk 7', es: 'Leche 7' },
    variant: { product: milk, variant: same('7') },
    note: 'Leche 7 901 234 ml',
  },
  {
    language: 'en',
    text: 'Milk 1,5 l',
    names: { ru: 'Молоко 5,1 l', en: 'Milk 5,1 l', es: 'Leche 5,1 l' },
    variant: { product: milk, variant: same('5,1 l') },
    note: 'Milk 1,5 l',
  },
  {
    language: 'ru',
    text: 'Молоко 2 кг',
    names: { ru: 'Молоко 2 кг', en: 'Milk 2 l', es: 'Leche 2 g' },
    variant: { product: milk, variant: { ru: '2 кг', en: '2 l', es: '2 g' } },
    note: 'Молоко 2 кг',
  },
  {
    language: 'en',
    text: 'Milk 2 l',
    names: { ru: 'Молоко 2 кг', en: 'Milk 2 l', es: 'Leche 2 g' },
    variant: { product: milk, variant: { ru: '2 кг', en: '2 l', es: '2 g' } },
    note: 'Milk 2 l',
  },
  {
    language: 'es',
    text: 'Leche 2 g',
    names: { ru: 'Молоко 2 кг', en: 'Milk 2 l', es: 'Leche 2 g' },
    variant: { product: milk, variant: { ru: '2 кг', en: '2 l', es: '2 g' } },
    note: 'Leche 2 g',
  },
];

/** What needs no note, only its quantity, or gets a note it could do without. */
export const CONTROL: NoteExample[] = [
  {
    language: 'ru',
    text: 'Соль по вкусу',
    names: { ru: 'Соль по вкусу', en: 'Salt', es: 'Sal' },
    note: 'по вкусу',
  },
  { language: 'en', text: 'Milk', names: milk, note: null },
  {
    language: 'en',
    text: 'Sea salt',
    names: { ru: 'Соль морская', en: 'Sea salt', es: 'Sal marina' },
    note: null,
  },
  { language: 'en', text: 'Milk 1 000 ml', names: milk, note: '1 000 ml' },
  { language: 'en', text: '7 Up', names: same('7 Up'), note: null },
  {
    language: 'en',
    text: 'Omega 3',
    names: { ru: 'Омега 3', en: 'Omega 3', es: 'Omega 3' },
    note: 'Omega 3',
  },
  {
    language: 'en',
    text: 'Door pinch guards',
    names: {
      ru: 'Защита от защемления пальцев дверью',
      en: 'Door pinch guards',
      es: 'Protectores para dedos en puertas',
    },
    note: 'pinch',
  },
];

export type DividedExample = {
  language: 'ru' | 'en' | 'es';
  text: string;
  /** What is written: the Russian name of the product and its note. */
  items: Array<[product: string, note: string | null]>;
};

/** The products of `DIVIDED`. */
export const PANTRY: Names[] = [
  milk,
  { ru: 'Хлеб', en: 'Bread', es: 'Pan' },
  { ru: 'Яйца', en: 'Eggs', es: 'Huevos' },
  { ru: 'Сахар', en: 'Sugar', es: 'Azúcar' },
];

/** Stage 3 (FR-1, FR-3): the import divides the line by itself, and every product has a card. */
export const DIVIDED: DividedExample[] = [
  {
    language: 'ru',
    text: 'молоко, хлеб, яйца',
    items: [
      ['Молоко', null],
      ['Хлеб', null],
      ['Яйца', null],
    ],
  },
  {
    language: 'en',
    text: 'Milk 2 l; Bread 1 pc',
    items: [
      ['Молоко', '2 l'],
      ['Хлеб', '1 pc'],
    ],
  },
  { language: 'en', text: 'milk, 2 pcs', items: [['Молоко', '2 pcs']] },
  // A piece without a name: nobody can tell whose it is.
  {
    language: 'en',
    text: 'Milk 2 l; 500 g, Sugar',
    items: [
      ['Молоко', 'Milk 2 l; 500 g, Sugar'],
      ['Сахар', 'Milk 2 l; 500 g, Sugar'],
    ],
  },
  {
    language: 'ru',
    text: 'Молоко 2 л; 500 г, Сахар',
    items: [
      ['Молоко', 'Молоко 2 л; 500 г, Сахар'],
      ['Сахар', 'Молоко 2 л; 500 г, Сахар'],
    ],
  },
  {
    language: 'es',
    text: 'Leche 2 l; 500 g, Azúcar',
    items: [
      ['Молоко', 'Leche 2 l; 500 g, Azúcar'],
      ['Сахар', 'Leche 2 l; 500 g, Azúcar'],
    ],
  },
  {
    language: 'en',
    text: '- 500 g; Milk, Sugar',
    items: [
      ['Молоко', '500 g; Milk, Sugar'],
      ['Сахар', '500 g; Milk, Sugar'],
    ],
  },
  {
    language: 'en',
    text: 'Milk, Sugar, 2 |',
    items: [
      ['Молоко', 'Milk, Sugar, 2 |'],
      ['Сахар', 'Milk, Sugar, 2 |'],
    ],
  },
  {
    language: 'ru',
    text: 'Молоко, сахар, по вкусу',
    items: [
      ['Молоко', 'Молоко, сахар, по вкусу'],
      ['Сахар', 'Молоко, сахар, по вкусу'],
    ],
  },
  // Stage 4: a number with a multiplication sign is such a piece too.
  {
    language: 'en',
    text: 'Milk 2 l; 4 x, Sugar',
    items: [
      ['Молоко', 'Milk 2 l; 4 x, Sugar'],
      ['Сахар', 'Milk 2 l; 4 x, Sugar'],
    ],
  },
  {
    language: 'en',
    text: 'Milk, 4 x x 4; Bread',
    items: [
      ['Молоко', 'Milk, 4 x x 4; Bread'],
      ['Хлеб', 'Milk, 4 x x 4; Bread'],
    ],
  },
  {
    language: 'en',
    text: 'Milk, 4x x4; Bread',
    items: [
      ['Молоко', 'Milk, 4x x4; Bread'],
      ['Хлеб', 'Milk, 4x x4; Bread'],
    ],
  },
  { language: 'en', text: 'Milk, x 4', items: [['Молоко', '4']] },
  // Punctuation alone is not a piece of anything.
  {
    language: 'en',
    text: 'Milk 2 l; -, Sugar',
    items: [
      ['Молоко', '2 l'],
      ['Сахар', null],
    ],
  },
  // A number with a full stop inside a line is not the marker of a list.
  {
    language: 'en',
    text: 'Milk 2 l; 2. 5 kg Sugar',
    items: [
      ['Молоко', '2 l'],
      ['Сахар', '2. 5 kg'],
    ],
  },
  {
    language: 'ru',
    text: 'Молоко 2 л; 2. 5 кг сахар',
    items: [
      ['Молоко', '2 л'],
      ['Сахар', '2. 5 кг'],
    ],
  },
  {
    language: 'es',
    text: 'Leche 2 l; 2. 5 kg azúcar',
    items: [
      ['Молоко', '2 l'],
      ['Сахар', '2. 5 kg'],
    ],
  },
  {
    language: 'en',
    text: '1. Milk 2 l, 2) Sugar',
    items: [
      ['Молоко', '2 l'],
      ['Сахар', '2)'],
    ],
  },
];
