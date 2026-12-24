import { describe, expect, it } from 'vitest';
import { parseImportLine, parseImportText, readIngredients } from './import-lines';

// AC-1 of AGE-2096, stage 2: how the lines of a list or a recipe are read. A row is the line as
// written, the product words, the note, and what "Ingredients only" does with the line when
// nothing else is known about the text: it stays `in`, stays in with a mark to `check`, or is left
// `out`. The mark of an unclear quantity does not depend on the switch.

type Example = [
  text: string,
  name: string,
  note: string | undefined,
  result: 'in' | 'check' | 'out',
];

const none = undefined;
const examples: Record<string, Example[]> = {
  'quantities in Russian': [
    ['Мука 1/2 стакана', 'Мука', '1/2 стакана', 'in'],
    ['½ лимона', 'Лимона', '½', 'in'],
    ['1 1/2 стакана молока', 'Молока', '1 1/2 стакана', 'in'],
    ['Сахар 1½ ст. л.', 'Сахар', '1½ ст. л.', 'in'],
    ['1 ч.л. соли', 'Соли', '1 ч.л.', 'in'],
    ['2 столовые ложки масла', 'Масла', '2 столовые ложки', 'in'],
    ['2–3 зубчика чеснока', 'Чеснока', '2–3 зубчика', 'in'],
    ['Яйца 2-3', 'Яйца', '2-3', 'in'],
    ['2 яйца', 'Яйца', '2', 'in'],
    ['3 банки томатов по 400 г', 'Томатов', '3 банки, по 400 г', 'in'],
    ['Щепотка соли', 'Соли', 'Щепотка', 'in'],
    ['Полтора стакана муки', 'Муки', 'Полтора стакана', 'in'],
    ['Соль по вкусу', 'Соль', 'по вкусу', 'in'],
    ['Перец чёрный — по вкусу', 'Перец чёрный', 'по вкусу', 'in'],
    ['Мука ........ 200 г', 'Мука', '200 г', 'in'],
    ['Сахар ~200 г', 'Сахар', '~200 г', 'in'],
    ['Сок 2x200 мл', 'Сок', '2x200 мл', 'in'],
    ['Сок 0,5 л x 3', 'Сок', '0,5 л, 3', 'in'],
    ['Масло - 50 г + для формы', 'Масло для формы', '50 г', 'in'],
    ['Мука 1 000 г', 'Мука', '1 000 г', 'in'],
    ['Соль', 'Соль', none, 'in'],
  ],
  'quantities in English': [
    ['1/2 cup sugar', 'Sugar', '1/2 cup', 'in'],
    ['2 cups of flour', 'Flour', '2 cups', 'in'],
    ['1 ½ tbsp olive oil', 'Olive oil', '1 ½ tbsp', 'in'],
    ['2–3 cloves garlic', 'Garlic', '2–3 cloves', 'in'],
    ['2 to 3 carrots', 'Carrots', '2 to 3', 'in'],
    ['Eggs 3', 'Eggs', '3', 'in'],
    ['3 eggs', 'Eggs', '3', 'in'],
    ['3 x eggs', 'Eggs', '3 x', 'in'],
    ['Eggs x 3', 'Eggs', '3', 'in'],
    ['a pinch of salt', 'Salt', 'a pinch', 'in'],
    ['1 (400 g) can tomatoes', 'Tomatoes', '1 (400 g) can', 'in'],
    ['Black pepper to taste', 'Black pepper', 'to taste', 'in'],
    ['Milk 2 l', 'Milk', '2 l', 'in'],
  ],
  'quantities in Spanish': [
    ['1/2 taza de azúcar', 'Azúcar', '1/2 taza', 'in'],
    ['2 cucharadas de aceite de oliva', 'Aceite de oliva', '2 cucharadas', 'in'],
    ['3 dientes de ajo', 'Ajo', '3 dientes', 'in'],
    ['2–3 zanahorias', 'Zanahorias', '2–3', 'in'],
    ['Una pizca de sal', 'Sal', 'Una pizca', 'in'],
    ['Medio kilo de tomates', 'Tomates', 'Medio kilo', 'in'],
    ['Pimienta negra al gusto', 'Pimienta negra', 'al gusto', 'in'],
    ['Pan blanco 1 ud', 'Pan blanco', '1 ud', 'in'],
    ['Huevos 4', 'Huevos', '4', 'in'],
  ],
  'a number that belongs to the product': [
    ['Мука 00 1 кг', 'Мука 00', '1 кг', 'in'],
    ['Кофе 3 в 1', 'Кофе 3 в 1', none, 'in'],
    ['Coffee 3 in 1 20 pcs', 'Coffee 3 in 1', '20 pcs', 'in'],
    ['7 Up 1 l', '7 Up', '1 l', 'in'],
    ['Diet 7 Up 2 l', 'Diet 7 Up', '2 l', 'in'],
    ['Кофе 3 в 1 200 г', 'Кофе 3 в 1', '200 г', 'in'],
    ['Сливки 20% 200 мл', 'Сливки', '20%, 200 мл', 'in'],
    ['Лапша 5 минут', 'Лапша 5 минут', none, 'check'],
    ['Arroz 10 minutos 1 kg', 'Arroz 10 minutos', '1 kg', 'check'],
  ],
  'reading errors': [
    // AC-10: "2 l" as the recognizer reads it on the pictures of stage 1. Neither a lone "|" after a
    // number nor "21" is ever changed; a person looks at them.
    ['Milk 2 |', 'Milk', '2 |', 'check'],
    ['Leche 21', 'Leche', '21', 'check'],
    ['Eggs 10', 'Eggs', '10', 'in'],
    ['Tomates 500 g', 'Tomates', '500 g', 'in'],
    ['Huevos 1', 'Huevos', '1', 'in'],
    // The same number in front of the name.
    ['21 Leche', 'Leche', '21', 'check'],
    ['21 молоко', 'Молоко', '21', 'check'],
    ['121 eggs', 'Eggs', '121', 'check'],
    ['21 té', '21 té', none, 'check'],
    ['1 huevo', 'Huevo', '1', 'in'],
    ['12 huevos', 'Huevos', '12', 'in'],
    ['21 uds huevos', 'Huevos', '21 uds', 'in'],
    ['21 шт яиц', 'Яиц', '21 шт', 'in'],
    ['21 min', '21 min', none, 'out'],
    ['Eggs 21 pcs', 'Eggs', '21 pcs', 'in'],
    ['Milk 1/2|', 'Milk', '1/2|', 'check'],
    ['Milk 2 | (fresh)', 'Milk', '2 |, fresh', 'check'],
    ['Leche entera 2|', 'Leche entera', '2|', 'check'],
    // A number with a word nobody knows is no quantity: "500 r" may as well be "7 Up".
    ['Молоко 2 1', 'Молоко 2', '1', 'in'],
    ['Мука 500 r', 'Мука 500 r', none, 'in'],
    ['2 | молока', 'Молока', '2 |', 'check'],
    ['Milk 2 I', 'Milk 2 I', none, 'in'],
    ['Мол0ко 1 л', 'Мол0ко', '1 л', 'check'],
    ['Toma7es 500 g', 'Toma7es', '500 g', 'check'],
    // The first letter is a Latin M.
    ['Mолоко 1 л', 'Mолоко', '1 л', 'check'],
    ['Ингредиенть:', 'Ингредиенть', none, 'out'],
    ['Пригатовление', 'Пригатовление', none, 'out'],
    ['lngredients', 'Lngredients', none, 'out'],
    ['lnstructions:', 'Lnstructions', none, 'out'],
    ['lngredientes', 'Lngredientes', none, 'out'],
    ['Preparacion', 'Preparacion', none, 'out'],
  ],
  // A letter where a digit should be: the text stays as it is written, whole and marked.
  'misread numbers': [
    ['Сыр 5OO г', 'Сыр 5OO г', none, 'check'],
    ['Сыр 5ооr', 'Сыр 5ооr', none, 'check'],
    ['Сыр 5OOг', 'Сыр 5OOг', none, 'check'],
    ['5ОО г сыра', '5ОО г сыра', none, 'check'],
    ['Мука 1 OOO г', 'Мука 1 OOO г', none, 'check'],
    ['Мука 2S0 г', 'Мука 2S0 г', none, 'check'],
    ['Мука S00 г', 'Мука S00 г', none, 'check'],
    ['Молоко I л', 'Молоко I л', none, 'check'],
    ['Молоко l,5 л', 'Молоко l,5 л', none, 'check'],
    ['Молоко О,5 л', 'Молоко О,5 л', none, 'check'],
    ['Мука 1l кг', 'Мука 1l кг', none, 'check'],
    ['Сахар З кг', 'Сахар З кг', none, 'check'],
    ['З0 г сахара', 'З0 г сахара', none, 'check'],
    ['Яйца 1O', 'Яйца 1O', none, 'check'],
    ['Яйца З', 'Яйца З', none, 'check'],
    ['З яйца', 'З яйца', none, 'check'],
    ['Сливки ЗЗ%', 'Сливки ЗЗ%', none, 'check'],
    ['Сыр (5OO г)', 'Сыр', '5OO г', 'check'],
    ['Кофе З в 1', 'Кофе З в 1', none, 'check'],
    ['свиная шея 6OO г', 'Свиная шея 6OO г', none, 'check'],
    ['Cheese 5OO g', 'Cheese 5OO g', none, 'check'],
    ['5oo g cheese', '5oo g cheese', none, 'check'],
    ['Eggs l0', 'Eggs l0', none, 'check'],
    ['lO eggs', 'lO eggs', none, 'check'],
    ['Eggs 1|0', 'Eggs 1|0', none, 'check'],
    ['Milk 2| kg', 'Milk 2| kg', none, 'check'],
    ['1/Z cup milk', '1/Z cup milk', none, 'check'],
    ['Tomatoes 1OO-2OO g', 'Tomatoes 1OO-2OO g', none, 'check'],
    ['Queso 3O0 g', 'Queso 3O0 g', none, 'check'],
    ['2OO ml de leche', '2OO ml de leche', none, 'check'],
    ['Leche l l', 'Leche l l', none, 'check'],
    ['Huevos 1O', 'Huevos 1O', none, 'check'],
    ['1O huevos', '1O huevos', none, 'check'],
  ],
  'names and units with such letters': [
    ['7up', '7up', none, 'in'],
    ['Витамин B12', 'Витамин B12', none, 'in'],
    ['Витамин В12 30 шт', 'Витамин В12', '30 шт', 'in'],
    ['Vitamin B12 100 pcs', 'Vitamin B12', '100 pcs', 'in'],
    ['Vitamina D3', 'Vitamina D3', none, 'in'],
    ['Coenzyme Q10', 'Coenzyme Q10', none, 'in'],
    ['Omega 3', 'Omega', '3', 'in'],
    ['Мука 00', 'Мука 00', none, 'in'],
    ['Батарейки AA', 'Батарейки AA', none, 'in'],
    ['Батарейки AAA 4 шт', 'Батарейки AAA', '4 шт', 'in'],
    ['Кофе 3в1', 'Кофе 3в1', none, 'in'],
    ['Сок в банке', 'Сок в банке', none, 'in'],
    ['Milk 2l', 'Milk', '2l', 'in'],
    ['2 l bottle milk', 'Bottle milk', '2 l', 'in'],
    ['Juice 16 oz', 'Juice', '16 oz', 'in'],
    ['Beef 5lb', 'Beef', '5lb', 'in'],
    ['Oil bottle', 'Oil bottle', none, 'in'],
    ['1 o 2 limones', 'Limones', '1 o 2', 'in'],
  ],
  headings: [
    ['Ингредиенты (на 4 порции):', 'Ингредиенты', 'на 4 порции', 'out'],
    ['СПОСОБ ПРИГОТОВЛЕНИЯ', 'СПОСОБ ПРИГОТОВЛЕНИЯ', none, 'out'],
    ['Для соуса:', 'Для соуса', none, 'out'],
    ['Для теста', 'Для теста', none, 'out'],
    ['Method', 'Method', none, 'out'],
    ['For the sauce:', 'For the sauce', none, 'out'],
    ['Elaboración', 'Elaboración', none, 'out'],
    ['Para la salsa:', 'Para la salsa', none, 'out'],
    // Something is written after the heading: it must not disappear with it.
    ['Ингредиенты: мука, яйца', 'Ингредиенты: мука, яйца', none, 'check'],
  ],
  steps: [
    ['Нарежьте лук кубиками', 'Нарежьте лук кубиками', none, 'out'],
    ['1. Лук нарежьте.', 'Лук нарежьте', none, 'out'],
    ['Нарезаем лук', 'Нарезаем лук', none, 'out'],
    ['Добавить соль', 'Добавить соль', none, 'out'],
    ['Добавьте 200 г муки и перемешайте', 'Добавьте муки и перемешайте', '200 г', 'out'],
    ['Лук мелко нарезать и обжарить', 'Лук мелко нарезать и обжарить', none, 'out'],
    ['Шаг 2', 'Шаг', '2', 'out'],
    ['Chop the onion.', 'Chop the onion', none, 'out'],
    ['Add 2 eggs', 'Add 2 eggs', none, 'out'],
    ['In a large bowl, mix flour and sugar', 'In a large bowl, mix flour and sugar', none, 'out'],
    [
      'The sauce should thicken after a while.',
      'The sauce should thicken after a while',
      none,
      'out',
    ],
    ['Picar la cebolla', 'Picar la cebolla', none, 'out'],
    ['Añade la sal y mezcla bien', 'Añade la sal y mezcla bien', none, 'out'],
    ['En un bol, mezclar la harina', 'En un bol, mezclar la harina', none, 'out'],
  ],
  'ingredients that look like steps': [
    ['Масло для жарки', 'Масло для жарки', none, 'in'],
    ['Петрушка мелко нарезанная', 'Петрушка мелко нарезанная', none, 'in'],
    ['Соль, перец, лавровый лист, масло.', 'Соль, перец, лавровый лист, масло', none, 'in'],
    ['Chopped parsley', 'Chopped parsley', none, 'in'],
    ['Baking powder 1 tsp', 'Baking powder', '1 tsp', 'in'],
    ['Roast beef 200 g', 'Roast beef', '200 g', 'in'],
    ['Roast beef', 'Roast beef', none, 'check'],
    ['Picadillo 500 g', 'Picadillo', '500 g', 'in'],
    ['Corte de cerdo', 'Corte de cerdo', none, 'check'],
    ['Лук (нарезать) 1 шт', 'Лук', 'нарезать, 1 шт', 'check'],
  ],
  'time, temperature and servings': [
    ['Время приготовления: 40 минут', 'Время приготовления: 40 минут', none, 'out'],
    ['1 ч 20 мин', '1 ч 20 мин', none, 'out'],
    ['Духовка 180 °C', 'Духовка 180 °C', none, 'out'],
    ['На 4 порции', 'На 4 порции', none, 'out'],
    ['Порций: 4–6', 'Порций', '4–6', 'out'],
    ['Prep time: 15 min', 'Prep time: 15 min', none, 'out'],
    ['Oven: 350°F', 'Oven: 350°F', none, 'out'],
    ['Serves 4', 'Serves', '4', 'out'],
    ['Makes 12 cookies', 'Makes 12 cookies', none, 'out'],
    ['Tiempo total: 1 hora 10 minutos', 'Tiempo total: 1 hora 10 minutos', none, 'out'],
    ['Horno a 200 grados', 'Horno a 200 grados', none, 'out'],
    ['Para 4 personas', 'Para 4 personas', none, 'out'],
    ['Вода 60 °C', 'Вода 60 °C', none, 'check'],
  ],
};

describe.each(Object.entries(examples))('%s', (_group, rows) => {
  it.each(rows)('"%s"', (text, name, note, result) => {
    const line = parseImportLine(text);
    expect([line.name, line.note]).toEqual([name, note]);
    const [{ out, check }] = readIngredients([line]);
    expect(out ? 'out' : check || line.unclear ? 'check' : 'in').toBe(result);
  });
});

/** `-` is left out, `?` stays in with a mark, `+` stays in; then the name and the note. */
const read = (text: string) => {
  const lines = parseImportText(text);
  return readIngredients(lines).map(({ out, check }, index) => {
    const { name, note, unclear, text: typed } = lines[index];
    if (out) return `- ${typed}`;
    return `${check || unclear ? '?' : '+'} ${name}${note ? ` | ${note}` : ''}`;
  });
};

describe('a whole recipe', () => {
  it('in Russian, with headings, a wrapped step and a second list', () => {
    expect(
      read(`Свинина с картофелем
Время приготовления: 1 час 20 минут
Порций: 4

Ингредиенты:
- свиная шея 600 г
- Картофель 1,5 кг
- Лук 2–3 шт.
- ½ лимона
Для соуса:
- Сметана 20% 200 г
- Чеснок 2 зубчика
- Соль по вкусу

Приготовление
1. Разогрейте духовку до 180 °C.
2. Нарежьте свинину и картофель крупными
кусками, добавьте 1 ч. л. соли
и перемешайте.
3. Запекайте 60 минут.`)
    ).toEqual([
      '? Свинина с картофелем',
      '- Время приготовления: 1 час 20 минут',
      '- Порций: 4',
      '- Ингредиенты:',
      '+ Свиная шея | 600 г',
      '+ Картофель | 1,5 кг',
      '+ Лук | 2–3 шт',
      '+ Лимона | ½',
      '- Для соуса:',
      '+ Сметана | 20%, 200 г',
      '+ Чеснок | 2 зубчика',
      '+ Соль | по вкусу',
      '- Приготовление',
      '- 1. Разогрейте духовку до 180 °C.',
      '- 2. Нарежьте свинину и картофель крупными',
      '- кусками, добавьте 1 ч. л. соли',
      '- и перемешайте.',
      '- 3. Запекайте 60 минут.',
    ]);
  });

  it('in English, without a heading over the steps', () => {
    expect(
      read(`Apple Pancakes
Serves 4 | Prep time: 10 min
Ingredients
2 cups flour
1 1/2 cups Milk
2 Eggs
Butter 2 tbsp
Milk 2 |
Salt to taste
Whisk the flour, milk and eggs.
Fry on both sides until golden brown.
Serve warm`)
    ).toEqual([
      '? Apple Pancakes',
      '- Serves 4 | Prep time: 10 min',
      '- Ingredients',
      '+ Flour | 2 cups',
      '+ Milk | 1 1/2 cups',
      '+ Eggs | 2',
      '+ Butter | 2 tbsp',
      '? Milk | 2 |',
      '+ Salt | to taste',
      '- Whisk the flour, milk and eggs.',
      '- Fry on both sides until golden brown.',
      '- Serve warm',
    ]);
  });

  it('in Spanish, with a misread heading and an ingredient among the steps', () => {
    expect(
      read(`Tortilla de patatas
Raciones: 4
lngredientes
4 Huevos
1 kg de patatas
1 cebolla
Aceite de oliva al gusto
Preparación:
Pelar las patatas y cortar en rodajas.
Freír 20 minutos a fuego lento.
Perejil 1 manojo`)
    ).toEqual([
      '? Tortilla de patatas',
      '- Raciones: 4',
      '- lngredientes',
      '+ Huevos | 4',
      '+ Patatas | 1 kg',
      '+ Cebolla | 1',
      '+ Aceite de oliva | al gusto',
      '- Preparación:',
      '- Pelar las patatas y cortar en rodajas.',
      '- Freír 20 minutos a fuego lento.',
      '? Perejil | 1 manojo',
    ]);
  });

  it('leaves an ordinary list as it is', () => {
    expect(read('Молоко\nХлеб белый 1 шт\nСыр\nмасло, яйца 10 шт')).toEqual([
      '+ Молоко',
      '+ Хлеб белый | 1 шт',
      '+ Сыр',
      '+ Масло, яйца | 10 шт',
    ]);
  });

  // Stage 3, FR-5: nobody knows whether it is a title or the first thing to buy.
  it.each([
    ['Соль\nИнгредиенты:\nМасло 30 мл', ['? Соль', '- Ингредиенты:', '+ Масло | 30 мл']],
    ['Salt\nIngredients:\nOil 30 ml', ['? Salt', '- Ingredients:', '+ Oil | 30 ml']],
    ['Sal\nIngredientes:\nAceite 30 ml', ['? Sal', '- Ingredientes:', '+ Aceite | 30 ml']],
  ])('keeps a single name above the heading and marks it: %j', (text, expected) => {
    expect(read(text)).toEqual(expected);
  });

  it('marks what may be a title when nothing says where the ingredients begin', () => {
    expect(read('Борщ\nСвекла 2 шт\nКапуста 500 г\nНарежьте овощи')).toEqual([
      '? Борщ',
      '+ Свекла | 2 шт',
      '+ Капуста | 500 г',
      '- Нарежьте овощи',
    ]);
    expect(read('Соль\nБорщ\nИнгредиенты\nСвекла 2 шт')).toEqual([
      '? Соль',
      '? Борщ',
      '- Ингредиенты',
      '+ Свекла | 2 шт',
    ]);
  });
});
