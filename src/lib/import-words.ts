// The closed word lists of the import rules (AGE-2096), in Russian, English and Spanish. The rules
// themselves are in import-lines.ts. Every word is written the way `fold` of product-words.ts gives
// it: lower case, no accents except `ñ`, and the plain letter for the Russian yo.

/** Headings of a part of a recipe. A line is compared as a whole, with a letter or two misread. */
export const INGREDIENT_HEADINGS = [
  ...['ингредиенты', 'список ингредиентов', 'состав', 'продукты', 'нам понадобится'],
  ...['вам понадобится', 'понадобится'],
  ...['ingredients', 'ingredient list', 'you will need', 'what you need', 'shopping list'],
  ...['ingredientes', 'lista de ingredientes', 'necesitas', 'necesitaras'],
];
/** What comes after one of these is not an ingredient: the steps, advice, nutrition. */
export const STEP_HEADINGS = [
  ...['приготовление', 'способ приготовления', 'процесс приготовления', 'инструкция'],
  ...['инструкция по приготовлению', 'как приготовить', 'как готовить', 'шаги'],
  ...[
    'пошаговый рецепт',
    'совет',
    'советы',
    'приятного аппетита',
    'примечание',
    'примечания',
    'пищевая ценность',
  ],
  ...['method', 'directions', 'instructions', 'preparation', 'steps', 'how to make', 'how to cook'],
  ...['cooking instructions', 'notes', 'tips', 'enjoy your meal', 'nutrition', 'nutrition facts'],
  ...['preparacion', 'elaboracion', 'instrucciones', 'pasos', 'modo de preparacion'],
  ...[
    'modo de elaboracion',
    'procedimiento',
    'consejos',
    'notas',
    'buen provecho',
    'informacion nutricional',
  ],
];

export const TIME_UNITS =
  /мин(?:ут[аыу]?)?|час(?:а|ов)?|ч(?!\.?\s*л)|сек(?:унд[аыу]?)?|min(?:s|utes?|utos?)?|h|hrs?|hours?|horas?|sec(?:s|onds?)?|segundos?/
    .source;
export const DEGREES = /[°º˚]\s*[cfс]?|градус(?:а|ов)?|degrees?|grados?/.source;
export const SERVINGS =
  /порци(?:я|и|й|ю)|персон[аыу]?|человека?|servings?|people|persons?|raciones|racion|porciones|porcion|personas?/
    .source;
export const ENERGY = /ккал|калори(?:я|и|й)|kcal|cal|calories|calorias/.source;

/** Words beside a time, a temperature or a number of servings that add no product to the line. */
export const DETAIL_WORDS = new Set(
  [
    'время времени приготовление приготовления подготовка подготовки готовка готовки выпечки',
    'выпекания запекания варки жарки общее активное всего итого около примерно на до при и или по',
    'температура духовка духовки духовке духовку выход количество калорийность градусов с c f',
    'prep preparation cook cooking bake baking active total time ready in at to for about approx',
    'and or oven temperature temp yield serves makes per serving calories hands on rest resting',
    'tiempo preparacion coccion horneado elaboracion total reposo listo en a para de por aprox y o',
    'horno temperatura rinde energia',
  ].flatMap((words) => words.split(' '))
);
/** The rest of such a line says how much the recipe gives: "Makes 12 cookies". */
export const YIELD_START = /^(?:выход|yields?|makes|serves|rinde|salen)(?!\p{L})\D*\d/u;
export const LABEL_START =
  /^(?:сложность|кухня|автор|источник|difficulty|cuisine|course|author|source|dificultad|cocina|autor|fuente)\s*:/u;

export const STEP_NUMBER = /^(?:шаг|этап|step|paso)\s*(?:№\s*)?\d/u;
/** "In a large bowl…", "Cuando hierva…". */
export const STEP_STARTS = new Set(
  [
    'в на когда пока после затем потом далее',
    'in on once when while after until meanwhile then using',
    'en cuando mientras despues luego hasta',
  ].flatMap((words) => words.split(' '))
);

/** The Russian forms are regular, so no list is needed: "cut", "boil", "we add". */
export const RUSSIAN_COMMAND =
  /^(?:\p{L}{2,}(?:й|и|ь)те(?:сь)?|\p{L}{3,}[аяуе]ем|(?:на|от|под)?(?:варим|жарим|солим|режем)|готовим|ставим)$/u;
export const RUSSIAN_INFINITIVE =
  /^(?!(?:пять|девять|десять|опять)$)(?:\p{L}{2,}[аяиеуы]ть(?:ся)?|запечь|испечь)$/u;
const verbs = (...lists: string[]) => new Set(lists.flatMap((words) => words.split(' ')));
/** Verbs that do not begin the name of a product. */
export const STEP_VERBS = verbs(
  'add arrange bake beat blend boil bring chill chop combine continue cook cover discard divide',
  'drain drizzle enjoy flip fold garnish heat keep knead leave let marinate melt peel place pour',
  'preheat prepare put reduce refrigerate remove repeat return rinse sauté saute serve set simmer',
  'soak spoon spread sprinkle stir strain taste transfer wash whisk',
  'añadir añade añada agregar agrega agregue amasar amasa batir bate bata calentar calienta caliente',
  'cocer cocinar cocina cocine colocar coloca coloque cortar corta cubrir cubre cubra cueza cuece',
  'decorar dejar deja deje derretir derrite dorar engrasar enfriar escurrir escurre espolvorear',
  'extender freir hervir hierve hornear hornea hornee incorporar incorpora incorpore lavar lava lave',
  'mezclar mezcla mezcle pelar pela pele picar pica pique poner pon ponga precalentar precalienta',
  'precaliente preparar prepara prepare rallar remover remueve remueva reservar retirar retira retire',
  'salpimentar saltear sazonar servir sirve sirva sofreir triturar untar verter vierte vierta'
);
/** Verbs that also begin the name of a product: "roast beef", "corte de cerdo", "tapa". */
export const DOUBTFUL_VERBS = verbs(
  'coat cool cut dice dry fry grate grill mince mix press roast roll season slice steam toast top',
  'toss trim turn corte tapa reserva ralla ase asa dore dora'
);

type Names = { ru: string; en: string; es: string };
/** FR-5: the meat whose cuts are kept. Poultry, offal and minced meat are products of their own. */
export const ANIMALS: ReadonlyArray<{ names: Names; forms: RegExp }> = [
  {
    names: { ru: 'Свинина', en: 'Pork', es: 'Cerdo' },
    forms: /^(?:свинин[аыуе]|свинин?ой|свин(?:ая|ую|ые|ых|ои|ой|ый|ого)|pork|cerdo|puerco)$/,
  },
  {
    names: { ru: 'Говядина', en: 'Beef', es: 'Carne de res' },
    forms:
      /^(?:говядин(?:а|ы|у|е|ой)|говяж(?:ья|ьи|ье|ий|ьего|ьей|ью|ьих)|beef|ternera|res|vacuno)$/,
  },
  {
    names: { ru: 'Баранина', en: 'Lamb', es: 'Cordero' },
    forms: /^(?:баранин(?:а|ы|у|е|ой)|баран(?:ья|ьи|ье|ий|ьего|ьей|ью|ьих)|ягненка|lamb|cordero)$/,
  },
];

/** The closed list of cuts. `names` are looked up as variants of the animal, `forms` are typed. */
export const CUTS: ReadonlyArray<{
  names: { ru: string[]; en: string[]; es: string[] };
  forms: RegExp;
}> = [
  {
    names: { ru: ['шея'], en: ['neck'], es: ['cuello'] },
    forms: /^(?:ше(?:я|и|ю|ей|йка|йки|йку)|ошеек|necks?|cuellos?|pescuezos?)$/,
  },
  {
    names: { ru: ['лопатка'], en: ['shoulder'], es: ['paleta'] },
    forms: /^(?:лопатк(?:а|и|у|ой)|shoulders?|paletas?|paletillas?|espaldillas?)$/,
  },
  {
    names: { ru: ['корейка'], en: ['loin'], es: ['lomo'] },
    forms: /^(?:корейк(?:а|и|у|ой)|loins?|lomos?)$/,
  },
  {
    names: { ru: ['вырезка'], en: ['tenderloin'], es: ['solomillo'] },
    forms: /^(?:вырезк(?:а|и|у|ой)|tenderloins?|solomillos?)$/,
  },
  {
    names: { ru: ['грудинка'], en: ['belly', 'brisket'], es: ['panceta', 'pecho'] },
    forms: /^(?:грудинк(?:а|и|у|ой)|bell(?:y|ies)|briskets?|pancetas?|pechos?)$/,
  },
  {
    names: { ru: ['рёбра'], en: ['ribs'], es: ['costillas'] },
    forms: /^(?:ребр[ао]|ребер|ребрышк[аио]|ребрышек|ribs?|costillas?|costillar)$/,
  },
  {
    names: { ru: ['окорок', 'нога'], en: ['leg'], es: ['pierna'] },
    forms: /^(?:окорок(?:а|ом)?|ног(?:а|и|у|ой)|legs?|piernas?)$/,
  },
  {
    names: { ru: ['рулька', 'голяшка'], en: ['shank'], es: ['codillo', 'jarrete'] },
    forms:
      /^(?:рульк(?:а|и|у|ой)|голяшк(?:а|и|у|ой)|shanks?|hocks?|codillos?|jarretes?|chamorros?)$/,
  },
  {
    names: { ru: ['огузок'], en: ['rump'], es: ['cadera'] },
    forms: /^(?:огузок|огузка|rump|cadera)$/,
  },
  {
    names: { ru: ['отбивная', 'отбивные'], en: ['chop', 'chops'], es: ['chuleta', 'chuletas'] },
    forms: /^(?:отбивн(?:ая|ые|ых|ую)|chops?|chuletas?)$/,
  },
];
/** Words that may stand beside a cut without making another product of it; they go to the note. */
export const CUT_DETAILS =
  /^(?:без|на|с|кости|костью|косточке|охлажденн(?:ая|ые|ый|ую|ой)|замороженн(?:ая|ые|ый|ую|ой)|свеж(?:ая|ие|ий|ую|ей)|boneless|bone-in|fresh|frozen|sin|con|hueso|fresc[oa]s?|congelad[oa]s?)$/;
export const CUT_LINKS = /^(?:de|del|of|из|от)$/;
/** "Carne de" says nothing about the cut or the animal. */
export const MEAT = 'carne';
export const MEAT_LINKS = /^del?$/;
