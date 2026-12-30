import { readGoogleAiAccess, readGoogleAiAccessMode } from '../src/lib/services/google-ai-access';
import type { PrismaClient } from '@prisma/client';
import { readFileSync } from 'fs';
import { join } from 'path';
import { visibleProductsWhere } from '../src/lib/product-visibility';
import { logFailure } from '../src/lib/log-failure';
import { runMonthlyBudgetedTextAiCall } from '../src/lib/text-ai-call';
import { generateGoogleText } from '../src/lib/services/google-text-generation';
import { textAiErrorCode } from '../src/lib/services/text-ai-errors';
import { openDatabase, runDatabaseScript } from './lib/database-script';

let prisma: PrismaClient;

type Command = 'reassign' | 'remove-duplicate-products' | 'import';

const commands: Command[] = ['reassign', 'remove-duplicate-products', 'import'];

type ReassignRule = {
  categoryName: string;
  productNames: string[];
};

const reassignRules: ReassignRule[] = [
  {
    categoryName: 'Рыба и морепродукты',
    productNames: [
      'Лобстер',
      'Креветки',
      'Краб',
      'Осьминог',
      'Кальмар',
      'Мидии',
      'Икра',
      'Рыба',
      'Лосось',
      'Тунец',
      'Сельдь',
    ],
  },
  {
    categoryName: 'Сладости',
    productNames: [
      'Шоколад',
      'Конфеты',
      'Печенье',
      'Кекс',
      'Торт',
      'Пирожные',
      'Мороженое',
      'Вафли',
      'Пудинг',
      'Мармелад',
      'Зефир',
    ],
  },
];

const usage = () => {
  console.log('Usage:');
  console.log('  npx tsx scripts/db-products.ts <command>');
  console.log('');
  console.log('Available commands:');
  commands.forEach((command) => console.log(`  - ${command}`));
};

async function reassignProducts() {
  for (const rule of reassignRules) {
    let category = await prisma.category.findUnique({
      where: { name: rule.categoryName },
    });

    if (!category) {
      category = await prisma.category.create({
        data: {
          name: rule.categoryName,
          nameEn: rule.categoryName,
          emoji: '🍬',
          order: 999,
        },
      });
      console.log(`➕ Created missing category: ${rule.categoryName}`);
    }

    const existingProducts = await prisma.product.findMany({
      where: { name: { in: rule.productNames }, isGlobal: true, familyId: null },
      select: { name: true },
    });

    const foundNames = new Set(existingProducts.map((p) => p.name));
    const missingNames = rule.productNames.filter((name) => !foundNames.has(name));

    const updateResult = await prisma.product.updateMany({
      where: { name: { in: rule.productNames }, isGlobal: true, familyId: null },
      data: { categoryId: category.id },
    });

    console.log(`✅ ${rule.categoryName}: moved ${updateResult.count} products to this category`);

    if (missingNames.length > 0) {
      console.log(`   Missing products: ${missingNames.join(', ')}`);
    }
  }
}

async function reportDuplicateProducts() {
  console.log('Deletion by name is disabled. Reporting shared catalogue matches only.');
  const products = await prisma.product.findMany({
    where: visibleProductsWhere({ userId: null }),
    select: { id: true, name: true, nameEn: true },
    orderBy: { id: 'asc' },
  });
  for (const field of ['name', 'nameEn'] as const) {
    const groups = new Map<string, string[]>();
    for (const product of products) {
      const name = product[field];
      if (!name) continue;
      const ids = groups.get(name) ?? [];
      ids.push(product.id);
      groups.set(name, ids);
    }
    for (const [name, ids] of groups) {
      if (ids.length > 1) console.log(`${field}: ${JSON.stringify(name)} (${ids.join(', ')})`);
    }
  }
}

async function importProducts() {
  console.log('📦 Starting bulk product import...\n');

  const access = readGoogleAiAccess('text');
  if (!access) {
    console.error(
      readGoogleAiAccessMode() === 'api-key'
        ? '❌ GOOGLE_GENAI_API_KEY or GEMINI_API_KEY not found in environment variables'
        : '❌ Google AI access is not configured. Check the settings named in GOOGLE_AI_NOT_CONFIGURED.'
    );
    process.exit(1);
  }
  const apiKey = access.mode === 'api-key' ? access.apiKey : undefined;

  const inputPath = join(process.cwd(), 'scripts', 'products-input.json');
  let productNames: string[];

  try {
    const rawData = readFileSync(inputPath, 'utf-8');
    productNames = JSON.parse(rawData);

    if (!Array.isArray(productNames)) {
      console.error('❌ products-input.json must contain an array of product names');
      process.exit(1);
    }

    console.log(`📝 Found ${productNames.length} products to import\n`);
  } catch {
    console.error('❌ Failed to read products-input.json');
    console.error('   Create the file with format: ["product1", "product2", ...]');
    process.exit(1);
  }

  const categories = await prisma.category.findMany({
    select: { id: true, name: true, nameEn: true },
  });

  if (categories.length === 0) {
    console.error('❌ No categories found in database. Please run seed first: npx prisma db seed');
    process.exit(1);
  }

  console.log(`📚 Found ${categories.length} categories in database\n`);

  const categoriesStr = categories.map((c) => `${c.nameEn} (${c.name})`).join(', ');

  const prompt = `You are a grocery categorization assistant. Given a list of product names, translate them to Russian and English, assign them to the most appropriate category, and suggest a Unicode emoji if one exists.

Available categories: ${categoriesStr}

Rules:
1. Translate each product name to both Russian (nameRu) and English (nameEn)
2. Assign each product to the MOST appropriate category from the list above
3. Suggest a single Unicode emoji that represents the product (e.g., 🍎 for apple)
4. If NO suitable emoji exists, use an empty string ""
5. Be precise with categories - use exact names from the list

Input products:
${productNames.map((name, i) => `${i + 1}. ${name}`).join('\n')}

Respond ONLY with valid JSON array in this exact format:
[
  {
    "nameRu": "Яблоко",
    "nameEn": "Apple",
    "categoryName": "Fruits",
    "emoji": "🍎"
  }
]`;

  console.log('🤖 Processing products with Gemini AI...\n');

  const { text: responseText } = await runMonthlyBudgetedTextAiCall(
    { prompt, db: prisma },
    async () => {
      const generated = await generateGoogleText({ apiKey, prompt });
      return generated;
    }
  );

  let jsonStr = responseText.trim();
  if (jsonStr.startsWith('```json')) {
    jsonStr = jsonStr
      .replace(/```json\n?/g, '')
      .replace(/```\n?/g, '')
      .trim();
  } else if (jsonStr.startsWith('```')) {
    jsonStr = jsonStr.replace(/```\n?/g, '').trim();
  }

  jsonStr = jsonStr.replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F\x7F]/g, ' ');

  const processedProducts: Array<{
    nameRu: string;
    nameEn: string;
    categoryName: string;
    emoji: string;
  }> = JSON.parse(jsonStr);

  console.log(`✅ AI processed ${processedProducts.length} products\n`);

  let successCount = 0;
  let skipCount = 0;

  for (const product of processedProducts) {
    const category = categories.find(
      (c) => c.nameEn === product.categoryName || c.name === product.categoryName
    );

    if (!category) {
      console.warn(
        `⚠️  Skipping "${product.nameRu}" - category "${product.categoryName}" not found`
      );
      skipCount++;
      continue;
    }

    const existingProduct = await prisma.product.findFirst({
      where: { familyId: null, OR: [{ name: product.nameRu }, { nameEn: product.nameEn }] },
    });

    if (existingProduct) {
      console.log(`  ⏭️  ${product.nameRu} (${product.nameEn}) - already exists, skipping`);
      skipCount++;
      continue;
    }

    try {
      await prisma.product.create({
        data: {
          name: product.nameRu,
          nameEn: product.nameEn,
          emoji: product.emoji || '📦',
          categoryId: category.id,
          isCustom: false,
          imageUrl: null,
        },
      });

      const emojiDisplay = product.emoji || '❌';
      console.log(`  ✅ ${emojiDisplay} ${product.nameRu} (${product.nameEn}) → ${category.name}`);
      successCount++;
    } catch (error) {
      logFailure(`  ❌ Failed to create "${product.nameRu}":`, error);
      skipCount++;
    }
  }

  console.log('\n🎉 Import completed!');
  console.log(`   ✅ Successfully imported: ${successCount}`);
  if (skipCount > 0) {
    console.log(`   ⚠️  Skipped: ${skipCount}`);
  }
}

async function main() {
  const command = process.argv[2] as Command | undefined;

  if (!command || !commands.includes(command)) {
    usage();
    process.exit(command ? 1 : 0);
  }
  prisma = await openDatabase();

  if (command === 'reassign') {
    await reassignProducts();
  } else if (command === 'remove-duplicate-products') {
    await reportDuplicateProducts();
  } else if (command === 'import') {
    await importProducts();
  }
}

void runDatabaseScript('DB products error:', main, (what, error) => {
  // `import` also calls Google, whose failures have codes of ours.
  const code = textAiErrorCode(error);
  if (code === 'UNKNOWN') logFailure(what, error);
  else console.error(what, code);
});
