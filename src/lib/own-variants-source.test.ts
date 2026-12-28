// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// AC-10 of AGE-1980. A query of `product_variants` that names no owner shows or changes the own
// variant of a person for somebody else. This test reads the source: every place that reads or
// writes variants stands in one of the two lists below. Before a new one is entered, look whose
// variants it means: `RULED` are the places that name them, `ALLOWED` those that do not, with the
// reason why each is safe. A new place fails here in either case.

/** What makes a query safe by itself: the shared variants, those the scope sees, or one owner. */
const RULE =
  /SHARED_VARIANTS|visibleVariants(Where|Sql)|variantsOfVisibleProductsWhere|createdById: userId|"createdById" = \$\{/;

type Reasons = Record<string, [count: number, reason: string]>;
const ONE = 'variantOfItemProduct keeps or drops it: a relation to one row takes no condition';
const LOCK = 'a lock of the table; it reads no row';
const NEW = 'creates a shared variant, without an owner';
const FOUND = 'the id comes from a query under the rule in the same operation';

const ALLOWED: Record<string, Reasons> = {
  'scripts/backup/test/integration.test.mjs': { sql: [1, 'a table of its own test database'] },
  'scripts/check-own-variants.ts': { count: [1, 'counts the rows with an owner; prints a number'] },
  'scripts/db-transfer.ts': {
    sql: [1, LOCK],
    'relation variants': [
      3,
      'two questions "is any left"; pictures of private products it refuses',
    ],
  },
  'scripts/lib/import-plan-binding.ts': { sql: [1, LOCK] },
  'scripts/lib/localized-pictures-backfill.ts': {
    'the model itself': [2, 'the name of the model in a type and as a key'],
    findMany: [1, 'pictures only, and an own variant has none; prints counts of pictures'],
    update: [1, 'writes only where the row has a picture'],
  },
  'scripts/lib/shopper-journey/catalogue.mjs': {
    'relation variants': [1, 'fills the disposable database of the shopper journey'],
  },
  'scripts/localized-pictures-backfill.ts': { 'the model itself': [1, 'a label'] },
  'src/app/api/favorites/route.ts': {
    'relation variant': [
      3,
      'the first is the rule itself; the other two read what it lets through',
    ],
  },
  'src/app/api/history/route.ts': { 'relation variant': [1, ONE] },
  'src/app/api/lists/[listId]/items/[itemId]/route.ts': { 'relation variant': [1, ONE] },
  'src/app/api/lists/[listId]/route.ts': { 'relation variant': [1, ONE] },
  'src/app/api/products/[productId]/route.ts': { create: [1, NEW] },
  'src/app/api/products/route.ts': {
    'relation variants': [
      4,
      'two take the rule from the constant above them; two are a new product',
    ],
  },
  'src/lib/account.ts': {
    'relation variant': [3, 'one through variantOfItemProduct; two are the rule and its select'],
    sql: [1, 'locks every variant of the private products that the deletion removes'],
  },
  'src/lib/services/admin-catalog.ts': {
    'relation variants': [1, 'any own variant or reference blocks deletion; no data is returned'],
  },
  'src/lib/services/catalog-cleanup.ts': {
    sql: [2, 'a lock of the table and a question about its keys'],
    'relation variants': [1, 'only owners: an own one is counted apart and refuses a conversion'],
    updateMany: [1, 'a merge moves the own variants too, each with its owner'],
    update: [1, FOUND],
    create: [1, NEW],
  },
  'src/lib/services/emoji-batch-import.ts': {
    findUnique: [1, 'readVariant refuses a row with an owner'],
    updateMany: [1, 'after readVariant'],
    update: [1, 'after readVariant'],
  },
  'src/lib/services/image-locale-cells.ts': { sql: [1, LOCK], update: [1, FOUND] },
  'src/lib/services/own-variants.ts': {
    sql: [1, LOCK],
    create: [1, 'the owner is the person, or nobody for a shared variant of an administrator'],
    update: [1, FOUND],
    delete: [1, FOUND],
  },
  'src/lib/services/own-link-visibility.ts': { sql: [1, LOCK] },
  'src/lib/services/own-products.ts': {
    sql: [3, 'locks: of the table, and of the variants of a product the person may delete'],
    findMany: [1, 'every variant of the own product that is deleted; ids, owners and references'],
  },
  'src/lib/services/product-creation.ts': { 'relation variants': [1, 'a product just created'] },
  'src/lib/services/spanish-names-report.ts': {
    findMany: [1, 'counts the rows with an owner apart from the shared ones; prints numbers only'],
  },
};

/** The places that name whose variants they mean, by the use and its number in the file. */
const RULED: Register = {
  'scripts/lib/import-plan-binding.ts': { findMany: 2 },
  'src/app/api/favorites/route.ts': { findFirst: 1 },
  'src/app/api/history/[historyId]/restore/route.ts': { findMany: 1 },
  'src/app/api/history/route.ts': { findMany: 1 },
  'src/app/api/lists/[listId]/items/route.ts': { findMany: 1 },
  'src/app/api/products/[productId]/route.ts': {
    findMany: 1,
    delete: 1,
    updateMany: 1,
    'relation variants': 1,
  },
  'src/lib/account.ts': { findMany: 1, 'relation variants': 1 },
  'src/lib/family/lists.ts': { sql: 2 },
  'src/lib/product-visibility.ts': { findMany: 1 },
  'src/lib/services/admin-catalog.ts': { sql: 1, findFirst: 1 },
  'src/lib/services/catalog-cleanup.ts': { findMany: 1 },
  'src/lib/services/catalog-image-audit.ts': { findMany: 1 },
  'src/lib/services/catalog-image-repair.ts': { findMany: 1, updateMany: 1 },
  'src/lib/services/catalog-inventory.ts': { findMany: 1 },
  'src/lib/services/emoji-batch-import.ts': { findMany: 1 },
  'src/lib/services/image-locale-membership.ts': { findMany: 1 },
  'src/lib/services/missing-pictures-report.ts': { count: 1, 'relation variants': 1 },
  'src/lib/services/own-link-visibility.ts': { sql: 1 },
  'src/lib/services/own-products.ts': { deleteMany: 1 },
  'src/lib/services/own-variants.ts': { findFirst: 1 },
  'src/lib/services/product-search.ts': { sql: 1, 'relation variants': 1 },
};

const MODEL = 'productVariant';
const TABLE = /\bproduct_variants\b/;
const RELATION = /^(variants|variant)$/;
const QUERY_PART = /^(select|include|where|data|omit|some|none|every|is|isNot|create|update)$/;

const nameOf = (node: ts.PropertyAssignment | ts.ShorthandPropertyAssignment) =>
  node.name.getText().replace(/['"]/g, '');

/** The condition of a query and nothing else: a select only reads the column. */
const conditionOf = (argument: ts.Node | undefined): string =>
  argument && ts.isObjectLiteralExpression(argument)
    ? argument.properties
        .filter((property) => property.name?.getText() === 'where')
        .map((property) => property.getText())
        .join()
    : '';

/** Whether this property is a part of a query and not of an answer or of a plain object. */
function inQuery(node: ts.PropertyAssignment | ts.ShorthandPropertyAssignment): boolean {
  for (let up: ts.Node = node.parent; up && !ts.isStatement(up); up = up.parent) {
    if (ts.isPropertyAssignment(up)) return QUERY_PART.test(nameOf(up));
    if (ts.isFunctionLike(up)) return false;
  }
  return false;
}
const looksLikeQuery = (value: ts.Expression) =>
  value.kind === ts.SyntaxKind.TrueKeyword ||
  (ts.isObjectLiteralExpression(value) &&
    value.properties.some((one) => QUERY_PART.test(one.name?.getText() ?? '')));

/** Every use of the table in a source text, and whether it names whose variants it means. */
export function variantUses(file: string, text: string): { use: string; ruled: boolean }[] {
  const found: { use: string; ruled: boolean }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isTypeNode(node)) return;
    const model = ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : '';
    if (model === MODEL) {
      const method = node.parent.parent;
      const isCall =
        ts.isPropertyAccessExpression(node.parent) &&
        ts.isPropertyAccessExpression(method) &&
        ts.isCallExpression(method.parent) &&
        method.parent.expression === method;
      // Anything else hands the whole model on, and nobody sees with which condition it is read.
      if (!isCall) found.push({ use: 'the model itself', ruled: false });
      else {
        const condition = conditionOf((method.parent as ts.CallExpression).arguments[0]);
        found.push({ use: method.name.text, ruled: RULE.test(condition) });
      }
    }
    if (ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) {
      const sql = node.getText();
      if (TABLE.test(sql)) found.push({ use: 'sql', ruled: RULE.test(sql) });
    }
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      RELATION.test(nameOf(node))
    ) {
      const value = ts.isPropertyAssignment(node) ? node.initializer : node.name;
      if (value.kind !== ts.SyntaxKind.FalseKeyword && (inQuery(node) || looksLikeQuery(value))) {
        found.push({ use: `relation ${nameOf(node)}`, ruled: RULE.test(conditionOf(value)) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return found;
}

type Uses = Record<string, number>;
type Register = Record<string, Uses>;

type FileUses = [file: string, uses: ReturnType<typeof variantUses>];

/** The places of these files as a register writes them: file, use, number. */
function placesOf(files: FileUses[], ruled: boolean): Register {
  const places: Register = {};
  for (const [file, found] of files) {
    for (const one of found) {
      if (one.ruled !== ruled) continue;
      const uses = (places[file] ??= {});
      uses[one.use] = (uses[one.use] ?? 0) + 1;
    }
  }
  return places;
}

const sources = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'scripts', 'prisma'],
  { encoding: 'utf8' }
)
  .split('\n')
  .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
  // Tests build their own disposable rows. Their runners and the shopper journey are not left out.
  .filter((file) => !/\.test\.tsx?$|^src\/test\//.test(file));

describe('every query of the variants names whose variants it means (AC-10)', () => {
  const files = sources.map((file): FileUses => [
    file,
    variantUses(file, readFileSync(file, 'utf8')),
  ]);

  it('finds no query without the rule outside the list of reasons', () => {
    const allowed = Object.entries(ALLOWED).map(([file, reasons]) => [
      file,
      Object.fromEntries(Object.entries(reasons).map(([key, [count]]) => [key, count])),
    ]);
    expect(placesOf(files, false)).toEqual(Object.fromEntries(allowed));
  });

  it('finds no place that follows the rule outside its list', () => {
    expect(placesOf(files, true)).toEqual(RULED);
  });

  it('fails for a new file that follows the rule until the file is entered', () => {
    const text = 'db.productVariant.findMany({ where: { id, ...SHARED_VARIANTS } })';
    const file = 'src/lib/new-reader.ts';
    const more: FileUses[] = [...files, [file, variantUses(file, text)]];
    expect(placesOf(more, false)).toEqual(placesOf(files, false));
    expect(placesOf(more, true)).not.toEqual(RULED);
    expect(placesOf(more, true)).toEqual({ ...RULED, [file]: { findMany: 1 } });
  });

  it.each([
    ['db.productVariant.findMany({ take: 1 })', ['findMany']],
    ['db.productVariant.findMany({ select: { createdById: true } })', ['findMany']],
    ['db.productVariant.count({ where: { id, ...SHARED_VARIANTS } })', []],
    ['db.productVariant.findMany({ where: visibleVariantsWhere({ userId }) })', []],
    ['const { productVariant } = db;', ['the model itself']],
    ["db['productVariant'].findMany()", ['the model itself']],
    ['read(db.productVariant)', ['the model itself']],
    ['db.$queryRaw`SELECT 1 FROM product_variants v`', ['sql']],
    ['db.$queryRawUnsafe("SELECT 1 FROM product_variants v")', ['sql']],
    ['db.$queryRaw`SELECT 1 FROM product_variants v WHERE ${SHARED_VARIANTS_SQL}`', []],
    ['db.product.findMany({ include: { variants: true } })', ['relation variants']],
    ['db.product.findMany({ include: { variants } })', ['relation variants']],
    ['db.product.findMany({ include: { variants: ALL } })', ['relation variants']],
    ['db.product.findMany({ include: { variants: { where: SHARED_VARIANTS } } })', []],
    ['db.product.count({ where: { variants: { some: {} } } })', ['relation variants']],
    ['db.item.findMany({ select: { variant: { select: { id: true } } } })', ['relation variant']],
    ['return { variants: markVariants(rows, id) }', []],
  ])('%s', (text, uses) => {
    const unruled = variantUses('x.ts', text).filter(({ ruled }) => !ruled);
    expect(unruled.map(({ use }) => use)).toEqual(uses);
  });
});
