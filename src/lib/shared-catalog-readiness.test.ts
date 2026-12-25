// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// A tripwire (AGE-1979, FR-11). The search for existing cards was accepted before there were family
// catalogues. The case that was open then is closed by PR D of AGE-2097 and has real tests: the
// family sees its card in the search, in the product form and in the import, and an outsider or a
// former member never sees it: `the products of a family` in
// src/lib/family/products.integration.test.ts and `an import into a family list` in
// src/lib/family/import.integration.test.ts.
//
// What stays here is the guard of every other place. A family product is written in one file, and
// the files below are the only ones that may search or show with the scope of a family. Whoever
// brings a family into another search trips this test, checks the same case for that place and only
// then adds the file.

const CASE =
  'the family sees its card, an outsider and a former member never do: check it for this place';

/** The only code that writes a family product. */
const WRITER = 'src/lib/family/products.ts';
/** The files that may use the scope of a family, and what for. */
const IN_SCOPE: Record<string, string> = {
  'src/lib/product-visibility.ts': 'the rule itself',
  'src/lib/services/product-search.ts': 'the search, in the scope its caller states',
  'src/lib/family/lists.ts': 'shows and accepts products in a list, by the membership it reads',
  'src/lib/family/products.ts': 'creates, paints and deletes after its check of the membership',
  'src/lib/family/import.ts': 'gives the import the family of the list, by the membership it reads',
  'src/lib/family/removals.ts': 'counts what a deletion takes away; shows nothing',
  'src/app/api/family/search/route.ts': 'the search of a member, by the membership it reads',
};

type Source = { file: string; text: string };
type Sign = 'creates a family product' | 'offers a family product';

/** Everything that searches the catalogue or decides whose products are visible. */
const SEARCH =
  /\b(searchProducts|searchManyProducts|visibleProductCards|visibleProducts(Where|Sql)|decideByName)\b/;
/** A scope of a family for a search that another file runs. */
const GIVEN_SCOPE = /\bscope\b\s*[:=]\s*\{\s*familyId\b(?!\s*:\s*(null|false)\b)/;
const OTHER_FAMILY = /\bfamilyId\b(?!['"]?\s*:\s*(null|false)\b)/;

const printer = ts.createPrinter({ removeComments: true });
const withoutComments = ({ file, text }: Source) =>
  printer.printFile(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));

/** What a source does with family products, whether or not it may. */
function signsIn(source: Source): Sign[] {
  if (!/family/i.test(source.text)) return [];
  const code = withoutComments(source);
  const signs: Sign[] = [];
  // guard_family_product() of the database refuses every write outside a transaction with this
  // setting, so no code can create a family product without naming it.
  if (/family_product_write/.test(code)) signs.push('creates a family product');
  if (
    (SEARCH.test(code) && OTHER_FAMILY.test(code)) ||
    GIVEN_SCOPE.test(code) ||
    /\bfamilyProductsSql\b/.test(code) ||
    /\bp\."familyId"/.test(code)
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

describe('the places that know the products of a family', () => {
  it('are the listed ones and no other', () => {
    const found = sources.flatMap((source) =>
      signsIn(source).map((sign) => ({ file: source.file, sign }))
    );
    const filesWith = (sign: Sign) =>
      found.filter((one) => one.sign === sign).map(({ file }) => file);
    expect(filesWith('creates a family product'), `Check before merging: ${CASE}`).toEqual([
      WRITER,
    ]);
    expect(filesWith('offers a family product').sort(), `Check before merging: ${CASE}`).toEqual(
      Object.keys(IN_SCOPE).sort()
    );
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
        file: 'src/lib/x.ts',
        text: "await tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${id}, true)`;",
      }),
    ],
    [
      'the product form with a family of the request',
      'offers a family product',
      () =>
        changed(
          'src/lib/services/product-creation-request.ts',
          '...target.scope, locale };',
          'familyId: body.familyId, locale };'
        ),
    ],
    [
      'the common search with a family',
      'offers a family product',
      () => changed('src/app/api/search/route.ts', '      userId,\n', '      familyId,\n'),
    ],
    [
      'the catalogue with a family',
      'offers a family product',
      () =>
        changed(
          'src/app/api/products/route.ts',
          'visibleProductsWhere({ userId: session?.user?.id })',
          'visibleProductsWhere({ familyId })'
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
      'a target of the import or of the product form with a family',
      'offers a family product',
      () => ({
        file: 'src/lib/x.ts',
        text: 'export const target = (familyId: string) => ({ scope: { familyId }, key: 1 });',
      }),
    ],
    [
      'a query with the rule of the family',
      'offers a family product',
      () => ({
        file: 'src/lib/x.ts',
        text: 'db.$queryRaw`FROM products p WHERE ${familyProductsSql(family)}`',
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
    const search = real('src/app/api/search/route.ts');
    const signsWith = (line: string) => signsIn({ ...search, text: `${search.text}\n${line}\n` });
    expect(signsWith('// familyId, familyProductsSql, clickmoji.family_product_write')).toEqual([]);
    expect(signsWith('export const publicOnly = { familyId: null };')).toEqual([]);
  });
});
