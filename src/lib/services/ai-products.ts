import { AI_INPUT_LIMITS, AiInputTooLargeError } from '@/lib/ai-input-validation';
import { generateGoogleText } from '@/lib/services/google-text-generation';

export const AI_PRODUCTS_PROMPT_VERSION = 'ai-products-v4';

export type ProductCategory = {
  id: string;
  name: string;
  nameEn: string;
  order?: number;
};

/** The compact view of a visible catalog product that the parser prompt can reference by id. */
export type CatalogProductPromptEntry = {
  id: string;
  name: string;
  nameEn: string;
  categoryName: string;
};

export type SmartProductResult = {
  nameRu: string;
  nameEn: string;
  categoryName: string;
  reasoning?: string;
};

export type ProcessedProduct = {
  nameRu: string;
  nameEn: string;
  categoryName: string;
};

export type ParsedShoppingListProduct = {
  /** The number of the source line in the prompt, from 1; null when the model gave none. */
  line: number | null;
  existingProductId?: string;
  nameRu: string;
  nameEn: string;
  categoryName: string;
  note?: string;
};

function stripJsonMarkdown(responseText: string) {
  let json = responseText.trim();
  if (json.startsWith('```json')) {
    json = json
      .replace(/```json\n?/g, '')
      .replace(/```\n?/g, '')
      .trim();
  } else if (json.startsWith('```')) {
    json = json.replace(/```\n?/g, '').trim();
  }

  return json.replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F\x7F]/g, ' ');
}

function assertString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseJson(responseText: string) {
  if (!assertString(responseText)) {
    throw new Error('AI response is empty');
  }

  return JSON.parse(stripJsonMarkdown(responseText));
}

export function parseSmartProductResponse(responseText: string): SmartProductResult {
  const parsed = parseJson(responseText) as Partial<SmartProductResult>;

  if (
    !assertString(parsed.nameRu) ||
    !assertString(parsed.nameEn) ||
    !assertString(parsed.categoryName)
  ) {
    throw new Error('Invalid smart product AI response');
  }

  return {
    nameRu: parsed.nameRu,
    nameEn: parsed.nameEn,
    categoryName: parsed.categoryName,
    ...(assertString(parsed.reasoning) ? { reasoning: parsed.reasoning } : {}),
  };
}

function isProcessedProduct(value: unknown): value is ProcessedProduct {
  const product = value as Partial<ProcessedProduct>;
  return (
    !!product &&
    assertString(product.nameRu) &&
    assertString(product.nameEn) &&
    assertString(product.categoryName)
  );
}

export function parseProcessedProductsResponse(responseText: string): ProcessedProduct[] {
  const parsed = parseJson(responseText);
  if (!Array.isArray(parsed) || !parsed.every(isProcessedProduct)) {
    throw new Error('Invalid bulk product AI response');
  }
  return parsed.map(({ nameRu, nameEn, categoryName }) => ({ nameRu, nameEn, categoryName }));
}

// A parser entry names the source line and either refers to a visible catalog product
// (`existingProductId`) or is a complete new-product proposal, or both. Fields that are absent are kept as empty strings so the route can
// still report the entry; it validates the id against the catalog and cleans the proposal.
function parseShoppingListEntry(value: unknown): ParsedShoppingListProduct | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const existingProductId = assertString(entry.existingProductId)
    ? entry.existingProductId.trim()
    : undefined;
  const nameRu = assertString(entry.nameRu) ? entry.nameRu.trim() : '';
  const nameEn = assertString(entry.nameEn) ? entry.nameEn.trim() : '';
  const categoryName = assertString(entry.categoryName) ? entry.categoryName.trim() : '';
  const line = Number.isSafeInteger(entry.line) ? (entry.line as number) : null;
  const note = assertString(entry.note) ? entry.note.trim() : undefined;

  const completeNewProduct = !!nameRu && !!nameEn && !!categoryName;
  if (!existingProductId && !completeNewProduct) return null;

  return {
    line,
    ...(existingProductId ? { existingProductId } : {}),
    nameRu,
    nameEn,
    categoryName,
    ...(note ? { note } : {}),
  };
}

// One unusable entry must not discard the rest of a pasted list: valid entries are returned and
// the others are reported back as `invalid`, so the route can list them as failed. A response
// that is not a JSON array is still an error.
export function parseShoppingListResponse(responseText: string): {
  products: ParsedShoppingListProduct[];
  invalid: unknown[];
} {
  const parsed = parseJson(responseText);
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid shopping list AI response');
  }
  const products: ParsedShoppingListProduct[] = [];
  const invalid: unknown[] = [];
  for (const entry of parsed) {
    const product = parseShoppingListEntry(entry);
    if (product) products.push(product);
    else invalid.push(entry);
  }
  return { products, invalid };
}

const CATEGORY_HINTS: Array<[RegExp, string]> = [
  [/dairy|молоч/i, 'milk, cream, sour cream, kefir, yogurt, cheese, butter, eggs'],
  [/bread|bakery|хлеб|выпеч/i, 'bread, rolls, pastry, flour'],
  [
    /pharm|аптек|health|здоров/i,
    'medicines, vitamins and personal care only; never food or drinks',
  ],
  [/meat|мяс/i, 'meat, poultry, sausage'],
  [/fish|рыб/i, 'fish and seafood'],
  [/vegetable|овощ|зелен/i, 'vegetables and greens'],
  [/fruit|фрукт|ягод/i, 'fruit and berries'],
  [/drink|beverage|напит/i, 'water, juice, soda, tea, coffee'],
  [/grocery|бакал|круп/i, 'grains, pasta, sugar, salt, oil, spices'],
  [/spice|спец|приправ/i, 'spices and seasoning'],
  [/frozen|замор/i, 'frozen food'],
  [/sweet|dessert|слад|кондитер/i, 'sweets, chocolate, desserts'],
  [/household|бытов|cleaning|хим/i, 'cleaning and household goods'],
  [/baby|дет/i, 'baby food and care'],
];

function categoryHint(category: ProductCategory) {
  const haystack = `${category.nameEn} ${category.name}`;
  return CATEGORY_HINTS.find(([pattern]) => pattern.test(haystack))?.[1];
}

function categoriesPrompt(categories: ProductCategory[]) {
  return categories
    .map((category) => {
      const hint = categoryHint(category);
      return `- ${category.nameEn} (${category.name})${hint ? ` — ${hint}` : ''}`;
    })
    .join('\n');
}

const compactField = (value: string) => value.replace(/\s+/g, ' ').trim();

function catalogPrompt(catalog: CatalogProductPromptEntry[]) {
  if (catalog.length === 0) return 'The visible catalog is empty.';
  const lines = catalog.map(
    (product) =>
      `- ${compactField(product.id)} | ${compactField(product.name)} | ${compactField(product.nameEn)} | ${compactField(product.categoryName)}`
  );
  return lines.join('\n');
}

export function buildSmartProductPrompt({
  productName,
  categoryId,
  categories,
}: {
  productName: string;
  categoryId?: string;
  categories: ProductCategory[];
}) {
  return `Prompt version: ${AI_PRODUCTS_PROMPT_VERSION}
You are a grocery product categorization assistant. Analyze the following product name and provide structured information.

Available categories: ${categoriesPrompt(categories)}

Product name: "${productName}"
${categoryId ? `Suggested category ID: ${categoryId}` : ''}

Tasks:
1. Set nameRu to the shopper's own name, cleaned only: remove quantities, units and punctuation and capitalise the first letter. If the name is Russian, keep the Russian word(s) — never translate Russian to English and back. If it is not Russian, give its Russian name.
2. Set nameEn to the English product name; this field only. If the name is English, keep the shopper's English word(s), cleaned the same way — never translate English to Russian and back.
3. Assign it to the MOST appropriate category from the available list; food and drinks never belong to a pharmacy category.

Rules:
- Use exact category names from the list
- Do not rename or "correct" a name that is already Russian
- If suggesting a category, explain why briefly

Respond ONLY with valid JSON in this exact format:
{
  "nameRu": "Манго",
  "nameEn": "Mango",
  "categoryName": "Fruits",
  "reasoning": "Mango belongs to the Fruits category"
}`;
}

export function buildBulkProductsPrompt({
  productNames,
  categories,
}: {
  productNames: string[];
  categories: ProductCategory[];
}) {
  return `Prompt version: ${AI_PRODUCTS_PROMPT_VERSION}
You are a grocery categorization assistant. Given a list of product names, assign each one to the most appropriate category.

Available categories:
${categoriesPrompt(categories)}

Rules:
1. nameRu is the shopper's own name, cleaned only: remove quantities, units and punctuation and capitalise the first letter. If the name is Russian, keep the Russian word(s) — never translate Russian to English and back. If it is not Russian, give its Russian name.
2. nameEn is the English product name; this field only. If the name is English, keep the shopper's English word(s), cleaned the same way — never translate English to Russian and back.
3. Assign each product to the MOST appropriate category from the list above; food and drinks never belong to a pharmacy category.
4. Be precise with categories - use exact names from the list

Input products:
${productNames.map((name, index) => `${index + 1}. ${name}`).join('\n')}

Respond ONLY with valid JSON array in this exact format:
[
  {
    "nameRu": "Яблоко",
    "nameEn": "Apple",
    "categoryName": "Fruits"
  }
]`;
}

export function buildShoppingListPrompt({
  lines,
  categories,
  catalog = [],
}: {
  lines: string[];
  categories: ProductCategory[];
  catalog?: CatalogProductPromptEntry[];
}) {
  return `Prompt version: ${AI_PRODUCTS_PROMPT_VERSION}
You are a shopping list parser. Parse the following numbered shopping list lines into structured product data.

Available categories (use the exact English name in categoryName):
${categoriesPrompt(categories)}

Catalog products visible to this shopper (id | Russian name | English name | category):
${catalogPrompt(catalog)}

Shopping list lines:
"""
${lines.map((line, index) => `${index + 1}. ${compactField(line)}`).join('\n')}
"""

Tasks:
1. Return one entry for each product of each line, with "line" set to the number of that line. A line usually names one product; return several entries with the same "line" only when it clearly lists several. Skip lines without a product. Never combine different lines.
2. Each entry describes the product:
   - nameRu: the shopper's own word(s), cleaned only — remove quantities, units and punctuation and capitalise the first letter. If the input is Russian, keep the Russian word(s): never translate them to English and back. If the input is not Russian, give its Russian name.
   - nameEn: the English product name; this field only. If the input is English, keep the shopper's English word(s), cleaned the same way — never translate English to Russian and back.
   - categoryName: the exact English category name from the list above; food and drinks never belong to a pharmacy category.
   - note: every quantity or attribute removed from the name ("20%", "2 шт", "1 л", "2L"), not part of nameRu.
3. If the line is the same product as a catalog entry above, also add "existingProductId" with that entry's id, copied exactly from the catalog. Never invent an id. The other fields still describe the shopper's own words.

Rules:
- Use exact category names from the list
- Do not translate, rename or "correct" the shopper's own word in either language

Respond ONLY with valid JSON array. Example:
[{ "line": 1, "nameRu": "Сметана", "nameEn": "Sour cream", "categoryName": "Dairy", "note": "20%" },
 { "line": 2, "existingProductId": "catalog-id", "nameRu": "Буханка", "nameEn": "Loaf", "categoryName": "Bakery", "note": "2 шт" }]`;
}

function assertPromptWithinLimit(prompt: string) {
  if (
    prompt.length > AI_INPUT_LIMITS.MAX_TEXT_PROMPT_CHARS ||
    Buffer.byteLength(prompt, 'utf8') > AI_INPUT_LIMITS.MAX_TEXT_PROMPT_BYTES
  ) {
    throw new AiInputTooLargeError('Text AI prompt exceeds maximum length');
  }
}

export async function analyzeSmartProduct({
  apiKey,
  productName,
  categoryId,
  categories,
  beforeRetry,
}: {
  apiKey?: string;
  productName: string;
  categoryId?: string;
  categories: ProductCategory[];
  beforeRetry?: () => Promise<void>;
}) {
  if (productName.trim().length > AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH) {
    throw new AiInputTooLargeError('Smart product name exceeds maximum length');
  }
  if (categoryId && categoryId.length > AI_INPUT_LIMITS.MAX_CATEGORY_ID_LENGTH) {
    throw new AiInputTooLargeError('Smart product categoryId exceeds maximum length');
  }
  const prompt = buildSmartProductPrompt({ productName, categoryId, categories });
  assertPromptWithinLimit(prompt);
  const { text: responseText, model } = await generateGoogleText({ apiKey, prompt, beforeRetry });
  return {
    result: parseSmartProductResponse(responseText),
    promptVersion: AI_PRODUCTS_PROMPT_VERSION,
    model,
  };
}

export async function processProductBatch({
  apiKey,
  productNames,
  categories,
}: {
  apiKey?: string;
  productNames: string[];
  categories: ProductCategory[];
}) {
  if (productNames.length > AI_INPUT_LIMITS.MAX_BULK_IMPORT_ITEMS) {
    throw new AiInputTooLargeError('Bulk import product count exceeds maximum');
  }
  let totalChars = 0;
  for (const name of productNames) {
    const trimmed = name.trim();
    if (trimmed.length > AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH) {
      throw new AiInputTooLargeError('Bulk import product name exceeds maximum length');
    }
    totalChars += trimmed.length;
    if (totalChars > AI_INPUT_LIMITS.MAX_BULK_IMPORT_TOTAL_CHARS) {
      throw new AiInputTooLargeError('Bulk import total text exceeds maximum length');
    }
  }
  const prompt = buildBulkProductsPrompt({ productNames, categories });
  assertPromptWithinLimit(prompt);
  const { text: responseText, model } = await generateGoogleText({ apiKey, prompt });
  return {
    products: parseProcessedProductsResponse(responseText),
    promptVersion: AI_PRODUCTS_PROMPT_VERSION,
    model,
  };
}

export async function parseShoppingListText({
  apiKey,
  lines,
  categories,
  catalog = [],
  claim,
  beforeRetry,
}: {
  apiKey?: string;
  lines: string[];
  categories: ProductCategory[];
  catalog?: CatalogProductPromptEntry[];
  /** See generateGoogleText: at most one request that may be billed. */
  claim?: () => Promise<void>;
  beforeRetry?: () => Promise<void>;
}) {
  if (lines.join('\n').length > AI_INPUT_LIMITS.MAX_IMPORT_TEXT_CHARS) {
    throw new AiInputTooLargeError('Shopping list text exceeds maximum length');
  }
  const prompt = buildShoppingListPrompt({ lines, categories, catalog });
  assertPromptWithinLimit(prompt);
  const { text: responseText, model } = await generateGoogleText({
    apiKey,
    prompt,
    claim,
    beforeRetry,
  });
  return {
    ...parseShoppingListResponse(responseText),
    promptVersion: AI_PRODUCTS_PROMPT_VERSION,
    model,
  };
}
