// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// A tripwire, not a feature test (AGE-1979, FR-11). The search for existing cards was accepted on a
// master without family catalogues. The tables of the family lists are in the schema since PR B of
// AGE-2097, but no application code creates a family product or offers one, so the case below is
// still open. It belongs to PR D of AGE-2097 (FR-10 creation, FR-11 search): whoever writes that
// code trips this test, must check the case and only then change the test.
//
// Until then a family product exists only when a test puts it in by hand, and nobody sees it, the
// members included: "a product of the family put in by hand" in family/access.integration.test.ts
// (search, search of the family, product form, import) and family/product-scope.test.ts (no query of
// the products without a scope). The cases of own Spanish names and of the Spanish interface are
// real tests since AGE-2095: spanish-search.integration.test.ts and src/i18n/messages.test.ts.

const CASE = [
  'PR D of AGE-2097 (FR-10, FR-11):',
  'a card of a family catalogue in the search, the product form and the import:',
  'the family owner sees it, a family member sees it, an outsider never does',
].join(' ');

type Source = { file: string; text: string };
type Sign = 'creates a family product' | 'offers a family product';

/** The rule for the products of a family; its two uses in the lists read and add by id. */
const RULE = 'src/lib/family/access.ts';
const RULE_USERS = [RULE, 'src/lib/family/lists.ts'];
/** Everything that searches the catalogue or decides whose products are visible. */
const SEARCH =
  /\b(searchProducts|searchManyProducts|visibleProductCards|visibleProducts(Where|Sql)|decideByName)\b/;
const OTHER_FAMILY = /\bfamilyId\b(?!['"]?\s*:\s*(null|false)\b)/;

const printer = ts.createPrinter({ removeComments: true });
const withoutComments = ({ file, text }: Source) =>
  printer.printFile(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));

/** What a source does with family products that master could not do when AGE-1979 was accepted. */
function signsIn(source: Source): Sign[] {
  if (!/family/i.test(source.text)) return [];
  const code = withoutComments(source);
  const signs: Sign[] = [];
  // guard_family_product() of the database refuses every write outside a transaction with this
  // setting, so no code can create a family product without naming it.
  if (/family_product_write/.test(code)) signs.push('creates a family product');
  if (
    (SEARCH.test(code) && OTHER_FAMILY.test(code)) ||
    (/\bfamilyProductSql\b/.test(code) && !RULE_USERS.includes(source.file)) ||
    (/\bp\."familyId"/.test(code) && source.file !== RULE)
  ) {
    signs.push('offers a family product');
  }
  return signs;
}

const sources: Source[] = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'scripts', 'prisma'],
  { encoding: 'utf8' }
)
  .split('\n')
  .filter((file) => /\.(ts|tsx|mts|mjs|js)$/.test(file))
  .filter((file) => !/\.test\.tsx?$|^src\/test\//.test(file))
  .map((file) => ({ file, text: readFileSync(file, 'utf8') }));

describe('what AGE-1979 could not check on master', () => {
  it('is still absent: no code creates a family product or offers one', () => {
    const open = sources.flatMap((source) =>
      signsIn(source).map((sign) => `${source.file} ${sign}`)
    );
    expect(open, `Check before merging: ${CASE}`).toEqual([]);
  });

  const real = (file: string) => sources.find((source) => source.file === file)!;
  const changed = (file: string, from: string, to: string): Source => {
    const { text } = real(file);
    expect(text, file).toContain(from);
    return { file, text: text.replace(from, () => to) };
  };

  it.each<[string, Sign, () => Source]>([
    [
      'a service that writes a family product',
      'creates a family product',
      () => ({
        file: 'src/lib/family/products.ts',
        text: "await tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${id}, true)`;",
      }),
    ],
    [
      'the product form with a family',
      'offers a family product',
      () =>
        changed(
          'src/app/api/products/smart-create/route.ts',
          'userId: dbUser.id, locale }',
          'userId: dbUser.id, locale, familyId }'
        ),
    ],
    [
      'the search of the family with its own products',
      'offers a family product',
      () => changed('src/app/api/family/search/route.ts', 'userId: null,', 'familyId: family.id,'),
    ],
    [
      'the common search with the rule of the family',
      'offers a family product',
      () =>
        changed(
          'src/lib/services/product-search.ts',
          'WHERE ${visibleProductsSql(userId)}',
          'WHERE ${familyProductSql(family)}'
        ),
    ],
    [
      'the common visibility with a family',
      'offers a family product',
      () =>
        changed(
          'src/lib/product-visibility.ts',
          '[{ isGlobal: true }',
          '[{ isGlobal: true }, { familyId }'
        ),
    ],
    [
      'the import with a family',
      'offers a family product',
      () => ({
        file: 'src/lib/services/text-import.ts',
        text: `${real('src/lib/services/text-import.ts').text}\nexport const scope = { familyId };`,
      }),
    ],
    [
      'a query of its own',
      'offers a family product',
      () => ({
        file: 'src/lib/x.ts',
        text: 'db.$queryRaw`FROM products p WHERE p."familyId" = 1`',
      }),
    ],
  ])('trips on %s', (_name, sign, source) => {
    expect(signsIn(source())).toEqual([sign]);
  });

  it('ignores a comment and a scope that keeps family products out', () => {
    const search = real('src/lib/services/product-search.ts');
    const signsWith = (line: string) => signsIn({ ...search, text: `${search.text}\n${line}\n` });
    expect(signsWith('// familyId, familyProductSql, clickmoji.family_product_write')).toEqual([]);
    expect(signsWith('export const publicOnly = { familyId: null };')).toEqual([]);
  });
});
