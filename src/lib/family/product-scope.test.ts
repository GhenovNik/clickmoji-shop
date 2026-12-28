// @vitest-environment node
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// FR-8a of AGE-2097. A product of a family is a row of `products`, so any query of `products` or
// `product_variants` that names no scope would show or change it for somebody who is not a member.
// This test reads the source: every query names its scope itself, or stands below with the reason
// why it cannot meet a family product. A new query without a scope fails here.

/** What makes a query safe by itself. `products_family_scope_check` keeps `isGlobal` and family apart. */
const SCOPE =
  /familyId: null|isGlobal: true|"isGlobal" = true|visibleProducts(Where|Sql)|variantsOfVisibleProductsWhere|pendingEmojiWhere|identityWhere|familyProductsSql|accessFilter/;

type Reasons = Record<string, [count: number, reason: string]>;
const BY_ID = 'the ids come from a scoped query of the same operation';
const VARIANTS = 'a family product has no variants (guard of the database)';
const CREATES = 'creates a product without familyId';

const ALLOWED: Record<string, Reasons> = {
  'prisma/seed.ts': { 'relation products': [1, CREATES] },
  'scripts/check-own-variants.ts': { 'productVariant.count': [1, 'only a number of all rows'] },
  'scripts/db-categories.ts': { 'relation products': [1, CREATES] },
  'scripts/db-products.ts': { 'product.create': [1, CREATES] },
  'scripts/db-transfer.ts': {
    'relation products': [3, 'a select that readCatalogue scopes, two questions "is any left"'],
    'product.findMany': [1, 'ids of the export; it refuses, and never writes, what it finds'],
    'product.findFirst': [1, '`omitted` names familyId null'],
    'product.deleteMany': [1, '`omitted` names familyId null'],
    'product.count': [1, 'ids of the export; it refuses, and never writes, what it finds'],
    'product.upsert': [1, 'ids of the export; the guard refuses the id of a family product'],
  },
  'scripts/lib/import-plan-binding.ts': { 'product.create': [1, CREATES] },
  'scripts/lib/legacy-picture-transition.ts': {
    'product.findMany': [1, 'the caller passes visibleProductsWhere'],
  },
  'scripts/lib/localized-pictures-backfill.ts': { 'productVariant.update': [1, VARIANTS] },
  'src/app/api/history/[historyId]/restore/route.ts': {
    'productVariant.findMany': [1, 'used only for the visible products of the same request'],
  },
  'src/app/api/lists/[listId]/items/route.ts': {
    'productVariant.findMany': [1, 'accepted only with the visible product of the same item'],
  },
  'src/app/api/products/[productId]/route.ts': {
    'productVariant.findMany': [1, BY_ID],
    'productVariant.delete': [1, BY_ID],
    'productVariant.updateMany': [1, BY_ID],
    'productVariant.create': [1, VARIANTS],
  },
  'src/app/api/products/bulk-import/route.ts': { 'product.create': [1, CREATES] },
  'src/app/api/products/route.ts': { 'product.create': [1, CREATES] },
  'src/lib/account.ts': {
    'sql products': [1, '"createdById" is the person; a family product has none'],
    'sql product_variants': [1, BY_ID],
    'product.findMany': [1, '`createdById` is the person; a family product has none'],
    'productVariant.findMany': [1, '`createdById` is the person; the product is asked for apart'],
    'product.deleteMany': [1, '`createdById` is the person; a family product has none'],
    'product.updateMany': [1, '`createdById` is the person; a family product has none'],
    'product.count': [1, '`createdById` is the person; a family product has none'],
  },
  'src/lib/family/lists.ts': {
    'sql product_variants': [1, 'accepted only with the product of the same item; no variants'],
  },
  'src/lib/family/products.ts': {
    'product.findFirst': [1, '`waiting` names the family of the membership'],
    'product.updateMany': [1, '`waiting` names the family of the membership'],
    'product.create': [1, 'the only one with a familyId: that of the locked family'],
    'product.delete': [1, 'the condition names the locked family'],
    'sql products': [2, 'locks a row of the locked family; asks about one of the own family'],
  },
  'src/lib/family/removals.ts': {
    'sql products': [1, 'counts the products of the one family of the mark'],
  },
  'src/app/api/categories/[categoryId]/route.ts': {
    'product.count': [1, 'any product blocks category deletion, including family products'],
  },
  'src/lib/services/admin-catalog.ts': {
    'sql product_variants': [1, BY_ID],
    'productVariant.findFirst': [1, BY_ID],
  },
  'src/lib/services/catalog-cleanup.ts': {
    'productVariant.updateMany': [1, BY_ID],
    'productVariant.findMany': [1, BY_ID],
    'productVariant.update': [1, BY_ID],
    'productVariant.create': [1, VARIANTS],
    'product.update': [3, BY_ID],
    'product.delete': [2, BY_ID],
  },
  'src/lib/services/catalog-image-repair.ts': { 'productVariant.updateMany': [1, BY_ID] },
  'src/lib/services/emoji-batch-import.ts': {
    'product.create': [1, CREATES],
    'product.findUnique': [2, 'the id of the plan; the answer is used only while isGlobal'],
    'product.update': [1, 'after the conditional write above it proved the same global product'],
    'productVariant.findUnique': [1, VARIANTS],
    'productVariant.updateMany': [1, VARIANTS],
    'productVariant.update': [1, VARIANTS],
  },
  'src/lib/services/image-locale-cells.ts': {
    'product.update': [1, BY_ID],
    'productVariant.update': [1, BY_ID],
  },
  'src/lib/services/missing-pictures-report.ts': {
    'relation products': [1, '`shared` names isGlobal true'],
    'product.count': [1, '`shared` names isGlobal true'],
    'productVariant.count': [1, '`shared` names isGlobal true'],
  },
  'src/lib/services/own-link-visibility.ts': {
    'sql products': [1, 'a lock of the rows; the next statement asks which of them are visible'],
    'sql product_variants': [1, 'a lock of the rows; the next statement asks which are visible'],
  },
  'src/lib/services/own-products.ts': {
    'sql products': [2, 'locks of the row; the next reads name the owner and no family'],
    'sql product_variants': [2, 'locks: of the table, and of the variants of that product'],
    'product.findMany': [1, 'own products by `ownProductWhere`: the owner, and no family'],
    'product.findFirst': [2, 'one product by `ownProductWhere`: the owner, and no family'],
    'product.update': [4, 'the product that the same transaction has found by `ownProductWhere`'],
    'product.delete': [1, 'the product that the same transaction has found by `ownProductWhere`'],
    'productVariant.findMany': [1, 'the variants of that product'],
    'productVariant.deleteMany': [1, 'own variants of that product by their ids'],
  },
  'src/lib/services/own-variants.ts': {
    'sql products': [1, 'locks the row; the next statements ask for the visible product'],
    'productVariant.update': [1, 'the own variant that the same transaction has found'],
    'productVariant.delete': [1, 'the own variant that the same transaction has found'],
    'productVariant.create': [1, VARIANTS],
  },
  'src/lib/personal-emoji.ts': {
    'sql products': [1, 'the picture of its owner; a family product has none'],
    'product.findFirst': [1, '`createdById` is the person; a family product has none'],
    'product.create': [1, CREATES],
  },
  'src/lib/personal-picture-rows.ts': {
    'sql products': [1, '"createdById" is one of the people; a family product has none'],
  },
  'src/lib/services/personal-emoji-request.ts': {
    'product.count': [1, 'one product by `ownProductWhere`: the owner, and no family'],
  },
  'src/lib/services/product-creation.ts': { 'product.create': [1, CREATES] },
  'src/lib/services/product-search.ts': { 'product.findMany': [1, BY_ID] },
};

const CLIENT_CALL = /^(product|productVariant)$/;
const SQL_TABLE = /\b(?:from|join|update|into)\s+"?(products|product_variants)"?(?![\w.])/gi;

// The condition of a query and nothing else: `isGlobal: true` in a select only reads the column.
const conditionOf = (argument: ts.Node | undefined): string =>
  argument && ts.isObjectLiteralExpression(argument)
    ? argument.properties
        .filter((property) => property.name?.getText() === 'where')
        .map((property) => property.getText())
        .join()
    : '';

/** Every query of the two tables in a source text, as `model.method`, `sql table` or `relation`. */
export function productQueries(file: string, text: string): { key: string; scoped: boolean }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: { key: string; scoped: boolean }[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      CLIENT_CALL.test(node.expression.expression.name.text)
    ) {
      const model = node.expression.expression.name.text;
      const scoped = SCOPE.test(conditionOf(node.arguments[0]));
      found.push({ key: `${model}.${node.expression.name.text}`, scoped });
    }
    if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const sql = node.getText();
      for (const [, table] of sql.matchAll(SQL_TABLE)) {
        found.push({ key: `sql ${table}`, scoped: SCOPE.test(sql) });
      }
    }
    // `products` of a category: a relation in a select, an include, a _count or a nested write.
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === 'products' &&
      (node.initializer.kind === ts.SyntaxKind.TrueKeyword ||
        (ts.isObjectLiteralExpression(node.initializer) &&
          /\b(select|include|where|create|some|none|every)\b/.test(node.initializer.getText())))
    ) {
      found.push({
        key: 'relation products',
        scoped: SCOPE.test(conditionOf(node.initializer)),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const sources = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'scripts', 'prisma'],
  { encoding: 'utf8' }
)
  .split('\n')
  .filter((file) => /\.(ts|tsx|mts|mjs|js)$/.test(file))
  // Tests, and the runners of database tests, build their own disposable rows.
  .filter(
    (file) =>
      !/\.test\.tsx?$|^src\/test\/|^scripts\/backup\/test\/|^scripts\/test-|shopper-journey/.test(
        file
      )
  );

describe('every query of the products names whose products it means (FR-8a)', () => {
  it('finds no query without a scope outside the list of reasons', () => {
    const unscoped: Record<string, Record<string, number>> = {};
    for (const file of sources) {
      for (const { key, scoped } of productQueries(file, readFileSync(file, 'utf8'))) {
        if (scoped) continue;
        const counts = (unscoped[file] ??= {});
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }
    const allowed = Object.fromEntries(
      Object.entries(ALLOWED).map(([file, reasons]) => [
        file,
        Object.fromEntries(Object.entries(reasons).map(([key, [count]]) => [key, count])),
      ])
    );
    expect(unscoped).toEqual(allowed);
  });

  it('sees each form of a query', () => {
    const seen = (text: string) => productQueries('x.ts', text);
    expect(seen('db.product.findMany({ take: 1 })')).toEqual([
      { key: 'product.findMany', scoped: false },
    ]);
    expect(seen('tx.productVariant.count()')).toEqual([
      { key: 'productVariant.count', scoped: false },
    ]);
    expect(seen('db.product.count({ where: { familyId: null } })')[0].scoped).toBe(true);
    expect(seen('db.product.findMany({ select: { isGlobal: true } })')[0].scoped).toBe(false);
    expect(seen('db.$queryRaw`SELECT 1 FROM products p WHERE p.id = ${id}`')).toEqual([
      { key: 'sql products', scoped: false },
    ]);
    expect(seen('db.category.findMany({ include: { products: true } })')).toEqual([
      { key: 'relation products', scoped: false },
    ]);
  });
});
