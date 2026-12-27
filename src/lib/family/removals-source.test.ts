// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// AC-5 of the addendum of AGE-2097 on family removals. The backup takes a family row that is gone
// without a mark for a loss. This test reads the source: every place that deletes rows of a family
// writes a mark first, or stands below with the reason why it needs none. A new one fails here, and
// so does any change or deletion of a mark.

const FAMILY_MODEL =
  /^(family|familyMember|familyList|familyItem|familyEvent|familyNotification|familyRemoval)$/;
const FAMILY_TABLE =
  'families|family_members|family_lists|family_items|family_events|family_notifications|family_removals';
/** Deletions of products: the database refuses each of them for a product of a family. */
const PRODUCT = 'the guard of the database refuses it for a product of a family';

type Found = { key: string; marked: boolean };

const SQL_DELETE = new RegExp(
  String.raw`\b(delete\s+from|truncate)\b[^;]*?\b(${FAMILY_TABLE}|products)\b`,
  'gi'
);
const SQL_MARK =
  /\b(insert\s+into|update|merge\s+into)\s+(?:only\s+)?(?:public\.)?"?family_removals\b/gi;

function sqlFound(text: string): string[] {
  // SQL comments may speak about a deletion.
  const sql = text.replace(/--[^\n]*/g, '');
  return [
    ...[...sql.matchAll(SQL_DELETE)].map(
      ([, verb, table]) => `sql ${verb.split(/\s/)[0]} ${table}`
    ),
    ...[...sql.matchAll(SQL_MARK)].map(([, verb]) => `sql ${verb.split(/\s/)[0]} family_removals`),
  ].map((key) => key.toLowerCase());
}

/** The nearest function around a node: its mark must stand before the deletion. */
const functionOf = (node: ts.Node): ts.Node => {
  let at = node.parent;
  while (at.parent && !ts.isFunctionLike(at)) at = at.parent;
  return at;
};

function marksBefore(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node) => {
    if (
      child.getStart() < node.getStart() &&
      ts.isAwaitExpression(child) &&
      ts.isCallExpression(child.expression) &&
      child.expression.expression.getText() === 'recordFamilyRemoval'
    ) {
      found = true;
    }
    ts.forEachChild(child, visit);
  };
  visit(functionOf(node));
  return found;
}

/** Every deletion of a family row or a product, and every write of a mark, in one source text. */
export function removals(file: string, text: string): Found[] {
  if (file.endsWith('.sql')) return sqlFound(text).map((key) => ({ key, marked: false }));
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Found[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const model = node.expression.name.text;
      const method = node.name.text;
      const deletes = /^delete/.test(method);
      const isMark = model === 'familyRemoval';
      if (
        (FAMILY_MODEL.test(model) && deletes) ||
        (model === 'product' && deletes) ||
        (isMark && /^(create|update|upsert)/.test(method))
      ) {
        found.push({ key: `${model}.${method}`, marked: !isMark && marksBefore(node) });
      }
    }
    // A nested write: `lists: { deleteMany: {} }` inside the data of another row.
    if (
      ts.isPropertyAssignment(node) &&
      /^(delete|deleteMany)$/.test(node.name.getText()) &&
      ts.isPropertyAssignment(node.parent.parent)
    ) {
      found.push({ key: `nested ${node.parent.parent.name.getText()}`, marked: false });
    }
    if (
      ts.isTemplateExpression(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isStringLiteral(node)
    ) {
      for (const key of sqlFound(node.getText())) {
        found.push({ key, marked: !key.includes('family_removals') && marksBefore(node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const ALLOWED: Record<string, Record<string, [count: number, reason: string]>> = {
  'prisma/migrations/20261224200000_add_family_tables/migration.sql': {
    'sql delete families': [1, 'the departure trigger; the mark is written before the departure'],
    'sql delete family_lists': [1, 'the departure trigger; the mark counts the same drafts'],
  },
  'scripts/db-products.ts': { 'product.deleteMany': [1, PRODUCT] },
  'scripts/db-transfer.ts': { 'product.deleteMany': [1, PRODUCT] },
  'src/app/api/products/[productId]/route.ts': { 'product.delete': [1, PRODUCT] },
  'src/lib/account.ts': { 'product.deleteMany': [1, PRODUCT] },
  'src/lib/family/removals.ts': {
    'sql insert family_removals': [1, 'the only writer of the marks'],
  },
  'src/lib/services/catalog-cleanup.ts': { 'product.delete': [2, PRODUCT] },
  'src/lib/services/own-products.ts': {
    'product.delete': [1, 'a product of the person, of no family, and no family row points at it'],
  },
};

const sources = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'scripts', 'prisma'],
  { encoding: 'utf8' }
)
  .split('\n')
  .filter((file) => /\.(ts|tsx|mts|cts|mjs|cjs|js|sql|sh|py)$/.test(file))
  // Tests, and the runners of database tests, build their own disposable rows.
  .filter(
    (file) =>
      !/\.test\.[a-z]+$|^src\/test\/|^scripts\/test-|^scripts\/backup\/test\/|shopper-journey/.test(
        file
      )
  );

describe('every deletion of family rows leaves a mark (FR-2, FR-4)', () => {
  it('finds none without a mark outside the list of reasons, and no change of a mark', () => {
    const unmarked: Record<string, Record<string, number>> = {};
    const marked: Record<string, string[]> = {};
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      // Shell and Python have no syntax tree here: their whole text is read as SQL.
      const found = /\.(sh|py)$/.test(file) ? removals(`${file}.sql`, text) : removals(file, text);
      for (const { key, marked: ok } of found) {
        if (ok) (marked[file] ??= []).push(key);
        else (unmarked[file] ??= {})[key] = (unmarked[file][key] ?? 0) + 1;
      }
    }
    const counts = Object.entries(ALLOWED).map(([file, reasons]) => [
      file,
      Object.fromEntries(Object.entries(reasons).map(([key, [count]]) => [key, count])),
    ]);
    expect(unmarked).toEqual(Object.fromEntries(counts));
    expect(marked).toEqual({
      'src/lib/family/lists.ts': ['familyItem.delete', 'familyList.delete'],
      'src/lib/family/membership.ts': ['familyMember.delete'],
      'src/lib/family/products.ts': ['product.delete'],
    });
  });

  it('sees each form of a deletion and of a change of a mark', () => {
    const seen = (text: string, file = 'x.ts') => removals(file, text);
    const bare = (key: string) => [{ key, marked: false }];
    const mark = 'await recordFamilyRemoval(tx, id, r);';
    const drop = 'await tx.familyList.delete({ where: { id } });';
    expect(seen(`async () => { ${drop} }`)).toEqual(bare('familyList.delete'));
    expect(seen(`async () => { ${mark} ${drop} }`)[0].marked).toBe(true);
    // After the deletion, without waiting for it, or in another function: that is no mark.
    expect(seen(`async () => { ${drop} ${mark} }`)[0].marked).toBe(false);
    expect(seen(`async () => { ${mark.replace('await ', '')} ${drop} }`)[0].marked).toBe(false);
    expect(seen(`async () => { ${mark} }; async () => { ${drop} }`)[0].marked).toBe(false);
    expect(seen('db.family.deleteMany()')).toEqual(bare('family.deleteMany'));
    expect(seen('db.product.delete({})')).toEqual(bare('product.delete'));
    expect(seen('db.$executeRaw`DELETE FROM "family_items" WHERE id = ${id}`')).toEqual(
      bare('sql delete family_items')
    );
    expect(seen(`query('TRUNCATE TABLE users, families CASCADE')`)).toEqual(
      bare('sql truncate families')
    );
    expect(seen('db.family.update({ data: { lists: { deleteMany: {} } } })')).toEqual(
      bare('nested lists')
    );
    for (const method of ['create', 'createMany', 'update', 'updateMany', 'upsert', 'deleteMany']) {
      expect(seen(`async () => { ${mark} db.familyRemoval.${method}({}) }`)).toEqual(
        bare(`familyRemoval.${method}`)
      );
    }
    expect(seen('db.$executeRaw`UPDATE family_removals SET number = 1`')).toEqual(
      bare('sql update family_removals')
    );
    expect(seen('DELETE FROM family_removals;', 'x.sql')).toEqual(
      bare('sql delete family_removals')
    );
    expect(seen('-- DELETE FROM families\nSELECT 1;', 'x.sql')).toEqual([]);
    expect(seen('db.familyRemoval.findMany({})')).toEqual([]);
  });
});
