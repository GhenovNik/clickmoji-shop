// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// AGE-2098, INV-2: the text of an error of Prisma, its adapter or pg never goes into a log. The tests
// with fakes prove the places we know. This one reads the sources, so that a new place cannot pass by.

/** Turns an error into something without its text. */
const SAFE = [
  'logFailure',
  'hiddenFailure',
  'closeDatabase',
  'safeErrorName',
  'safeErrorCode',
  'safeErrorTag',
  'textAiErrorCode',
  'textAiErrorLog',
  'summarizeEmojiGenerationFailure',
];

/** Classes of our own, whose texts and fields we write. None of them takes the text of another error. */
const OWN = [
  'OperatorError',
  'SafeOperationalError',
  'AiCostUnboundedError',
  'GoogleTextModelConfigurationError',
  // src/lib/auth-security.ts: Upstash, not the database
  'RedisConfigurationError',
  'RedisResponseError',
  // scripts/db-categories.ts and its parts
  'OperatorGuardError',
  'CliUsageError',
  'SectionConflictError',
  'PlanChangedError',
  // scripts/db-transfer.ts, scripts/db-restore.ts, scripts/db-target.ts
  'TransferError',
  'TransferConfigError',
  'RestoreError',
  'LocalTargetError',
  // scripts/catalog-inventory.ts
  'UsageError',
  'ExportRefused',
  // scripts/image-locale-cells.ts
  'ImageLocaleConflict',
  'InvalidImageLocaleCell',
];

/** The errors that go into a console with their text, and where they come from. */
const RAW: Record<string, [number, string]> = {
  'src/app/api/auth/forgot-password/route.ts': [
    1,
    'only sendPasswordResetEmail() is in this try; the errors of src/lib/email.ts are written by us',
  ],
  'src/app/api/auth/resend/route.ts': [
    1,
    'only sendVerificationEmail() is in this try; the errors of src/lib/email.ts are written by us',
  ],
  'src/app/api/auth/register/route.ts': [
    1,
    'only sendVerificationEmail() is in this try; the token is a query and has a try of its own',
  ],
  'src/app/api/emoji/search/route.ts': [
    1,
    'searches the data of emojibase in memory; neither it nor what it calls opens the database',
  ],
  'src/lib/refresh-query-cache.ts': [1, 'the console of the browser; a hook of React Query'],
  'src/lib/audit/npm-runner.ts': [1, 'the start of `npm audit`; no database in the module'],
  'src/lib/auth-security.ts': [
    1,
    'words of RedisResponseError or a code from a fixed list; Upstash, not the database',
  ],
  'src/lib/email.ts': [1, 'the name of an error of Resend, when it has letters only'],
  'src/lib/picture-text.ts': [1, 'the worker that reads letters on a picture; no database in it'],
  'src/lib/services/emoji-image-adapters.ts': [
    1,
    'classifyProviderFailure() gives a word from a fixed list; the call of the provider',
  ],
  'src/lib/services/emoji-legacy-ru-locales.ts': [
    2,
    'readFileSync() and JSON.parse() of a file of the operator, before openDatabase()',
  ],
  'src/lib/services/own-products.ts': [
    2,
    'ProductSearchError and UnknownOutcomeError keep the error as their cause and have fixed texts',
  ],
  'src/lib/services/own-variants.ts': [
    1,
    'VariantSearchError keeps the error as its cause and has a fixed text',
  ],
  'src/lib/smart-create.ts': [
    1,
    'the field `error` of an answer of our own API, read by the browser; our words, no error',
  ],
  'scripts/lib/database-script.ts': [
    1,
    'an error from before openDatabase(): the arguments and the files of the operator',
  ],
  'scripts/backup/cli.mjs': [
    2,
    'words of ConfigError, else a fixed text: the address and the names of settings are left out',
  ],
  'scripts/catalog-inventory.ts': [
    1,
    'databaseDiagnostic() gives codes that match a format, and safeErrorTag() a code',
  ],
  'scripts/db-categories.ts': [
    1,
    'failureMessage() gives the words of our own classes, else the name of the class',
  ],
  'scripts/db-transfer.ts': [1, 'the code of Prisma, when it is P and four digits'],
  'scripts/emoji-import.ts': [
    1,
    'JSON.parse() of the file of --replace-auth, before openDatabase()',
  ],
  'scripts/image-locale-cells.ts': [1, 'the code of Prisma, when it is P and four digits'],
};

const ERROR_NAME = /^(e|err|cause|reason|thrown|failure)$|error$/i;
const ERROR_FIELD = /^(error|err)$/;
const OPENS = /(\.\$disconnect|^openDatabase|^createPrismaPgAdapter)$/;

type Finding = { kind: 'raw' | 'smuggled' | 'open'; at: number };

const isFunction = (node: ts.Node) =>
  ts.isFunctionLike(node) && node.kind !== ts.SyntaxKind.FunctionType;

/** The names that `if (error instanceof Own)` proves to be ours. */
function provenOwn(condition: ts.Expression): string[] {
  if (ts.isParenthesizedExpression(condition)) return provenOwn(condition.expression);
  if (!ts.isBinaryExpression(condition)) return [];
  const { left, right, operatorToken } = condition;
  if (operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    const both = provenOwn(right);
    return provenOwn(left).filter((name) => both.includes(name));
  }
  if (operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && OWN.includes(right.getText())) {
    return [left.getText()];
  }
  return [];
}

/**
 * Three ways for the text of a caught error to get out:
 * - raw: it is among the arguments of a method of the console or of a stream of the process;
 * - smuggled: it is put into the text of a new error, which may then pass for ours;
 * - open: a client is made, or a connection closed, where no catch of the file is behind it.
 */
function findingsIn(source: string): Finding[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const found: Finding[] = [];
  /** `main()` without a catch is as open as what is inside it. */
  const started = new Set(
    file.statements.flatMap((node) =>
      ts.isFunctionDeclaration(node) &&
      node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword)
        ? [node.name?.text]
        : []
    )
  );

  const holds = (node: ts.Node, caught: Set<string>): boolean => {
    if (ts.isCallExpression(node) && SAFE.includes(node.expression.getText())) return false;
    if (ts.isConditionalExpression(node)) {
      const own = provenOwn(node.condition);
      const others = new Set([...caught].filter((name) => !own.includes(name)));
      return holds(node.whenTrue, others) || holds(node.whenFalse, caught);
    }
    // `error instanceof Error` and `error.name === 'x'` give a yes or a no.
    if (
      ts.isBinaryExpression(node) &&
      /^(===|!==|instanceof|in)$/.test(node.operatorToken.getText())
    )
      return false;
    // `result.error`: a summary that carries an error out of the function that caught it.
    if (ts.isPropertyAccessExpression(node) && ERROR_FIELD.test(node.name.text)) return true;
    if (ts.isIdentifier(node)) {
      const { parent } = node;
      const isName =
        (ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent)) &&
        parent.name === node;
      if (!isName && caught.has(node.text)) return true;
    }
    return ts.forEachChild(node, (child) => holds(child, caught) || undefined) ?? false;
  };

  const visit = (node: ts.Node, caught: Set<string>, covered: boolean) => {
    let known = caught;
    let guarded = covered;
    const add = (name: ts.Node | undefined) => {
      if (name) known = new Set([...known, name.getText()]);
    };
    if (ts.isTryStatement(node)) {
      visit(node.tryBlock, known, covered || Boolean(node.catchClause));
      if (node.catchClause) visit(node.catchClause, known, covered);
      if (node.finallyBlock) visit(node.finallyBlock, known, covered);
      return;
    }
    if (ts.isIfStatement(node)) {
      const own = provenOwn(node.expression);
      visit(node.expression, known, covered);
      visit(node.thenStatement, new Set([...known].filter((name) => !own.includes(name))), covered);
      if (node.elseStatement) visit(node.elseStatement, known, covered);
      return;
    }
    if (ts.isCatchClause(node)) add(node.variableDeclaration?.name);
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      // `const message = error.message` is the text under another name.
      if (holds(node.initializer, known)) {
        const scope = node.parent.parent.parent;
        ts.forEachChild(scope, (child) => {
          if (child.pos >= node.end)
            visit(child, new Set([...known, node.name.getText()]), covered);
        });
      }
    }
    if (isFunction(node)) {
      // What a function does is behind the catch of its caller, which `await main()` has to have.
      guarded = true;
      // A helper that is handed the error: `(error: unknown)`.
      for (const { name, type } of (node as ts.SignatureDeclaration).parameters) {
        if (type?.kind === ts.SyntaxKind.UnknownKeyword && ERROR_NAME.test(name.getText()))
          add(name);
      }
    }
    if (ts.isCallExpression(node)) {
      const called = node.expression.getText();
      if (ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const callback = node.arguments[method === 'then' ? 1 : 0];
        // The callback of a `.catch(...)` or the second one of a `.then(...)`.
        if ((method === 'catch' || method === 'then') && callback && isFunction(callback)) {
          const parameter = (callback as ts.ArrowFunction).parameters[0]?.name;
          visit(node.expression, known, true);
          for (const argument of node.arguments) {
            const names =
              argument === callback && parameter ? [...known, parameter.getText()] : known;
            visit(argument, new Set(names), covered);
          }
          return;
        }
        // A `.finally(...)` runs after the `.catch(...)` before it: nothing is behind it.
        if (method === 'finally' && callback && isFunction(callback)) {
          visit(node.expression, known, covered);
          const { body } = callback as ts.ArrowFunction;
          visit(body, known, covered);
          return;
        }
      }
      if (
        /^(console\.\w+|process\.std(err|out)\.write)$/.test(called) &&
        node.arguments.some((argument) => holds(argument, known))
      ) {
        found.push({ kind: 'raw', at: node.pos });
      }
      if (!guarded && (OPENS.test(called) || started.has(called))) {
        found.push({ kind: 'open', at: node.pos });
      }
    }
    if (ts.isNewExpression(node)) {
      const name = node.expression.getText();
      const [text] = node.arguments ?? [];
      if (/Error$/.test(name) && text && holds(text, known)) {
        found.push({ kind: 'smuggled', at: node.pos });
      }
      if (!guarded && name === 'PrismaClient') found.push({ kind: 'open', at: node.pos });
    }
    ts.forEachChild(node, (child) => visit(child, known, guarded));
  };
  visit(file, new Set(), false);
  // A name of a text is followed from its declaration, so one place can be met twice.
  return found.filter(
    ({ kind, at }, index) =>
      found.findIndex((other) => other.kind === kind && other.at === at) === index
  );
}

const filesOf = (root: string) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map((name) => path.join(root, name))
    .filter((name) => /\.(tsx?|mjs|sh)$/.test(name) && !/\.test\.\w+$/.test(name))
    .sort();
const read = (name: string) => readFileSync(name, 'utf8');

/** Raw and smuggled errors by file, and any open end at all. */
function countIn(files: string[]) {
  const counted: Record<string, number> = {};
  for (const name of files) {
    const count = findingsIn(read(name)).length;
    if (count) counted[name] = count;
  }
  return counted;
}
const allowedIn = (files: string[]) =>
  Object.fromEntries(
    Object.entries(RAW).flatMap(([name, [count]]) => (files.includes(name) ? [[name, count]] : []))
  );

const SITE = ['src/app', 'src/lib']
  .flatMap(filesOf)
  .concat('src/proxy.ts')
  // The console of the browser. No error of the database gets there.
  .filter((name) => !/^['"]use client['"]/m.test(read(name)));

/** Anything that shows that a script works with a database, a type of Prisma included. */
const DATABASE =
  /@prisma\/client|prisma-adapter|lib\/prisma'|database-script'|from 'pg'|PrismaClient|\b(psql|pg_dump|pg_restore|createdb|initdb)\b/;

/**
 * Every script, and part of one, that works with a database. How each of them makes the client, asks,
 * disconnects and ends is in the table of PR #290 (AGE-2098).
 */
const SCRIPTS = [
  'prisma/seed.ts',
  'scripts/age-1919-retain-category-images.ts',
  'scripts/audit-catalog-images.ts',
  'scripts/catalog-cleanup.ts',
  'scripts/catalog-inventory.ts',
  'scripts/check-item-indexes.ts',
  'scripts/check-own-variants.ts',
  'scripts/db-backup.ts',
  'scripts/db-categories.ts',
  'scripts/db-files.ts',
  'scripts/db-lists.ts',
  'scripts/db-products.ts',
  'scripts/db-restore.ts',
  'scripts/db-target.ts',
  'scripts/db-transfer.ts',
  'scripts/db-users.ts',
  'scripts/emoji-es-publish.ts',
  'scripts/emoji-import.ts',
  'scripts/emoji-legacy-ru-locales.ts',
  'scripts/guest-cleanup.ts',
  'scripts/image-locale-cells.ts',
  'scripts/lib/age-1919-apply.ts',
  'scripts/lib/age-1919-categories.ts',
  'scripts/lib/category-sections.ts',
  'scripts/lib/database-script.ts',
  'scripts/lib/import-plan-binding.ts',
  'scripts/lib/legacy-picture-transition.ts',
  'scripts/lib/localized-pictures-backfill.ts',
  'scripts/lib/uploadthing-host-backfill.ts',
  'scripts/lib/production-identity.mjs',
  'scripts/localized-pictures-backfill.ts',
  'scripts/postgres-docker-image.ts',
  'scripts/repair-catalog-images.ts',
  'scripts/report-missing-pictures.ts',
  'scripts/report-spanish-names.ts',
  'scripts/uploadthing-host-backfill.ts',
  'scripts/backup/cli.mjs',
  'scripts/backup/config.mjs',
  'scripts/backup/docker.mjs',
];
/** The same, but not read here, each for its reason. */
const NOT_READ: Record<string, string> = {
  'scripts/backup/container/dump.sh': 'the output of the container is ignored and not kept',
  'scripts/backup/container/verify.sh': 'the output of the container is ignored and not kept',
  'scripts/backup/test/fake-docker.mjs': 'a test: no database',
  'scripts/backup/test/real-postgres.mjs': 'a test: containers of its own',
  'scripts/lib/shopper-journey/services.mjs': 'a test: a cluster of its own with made-up rows',
  'scripts/lib/shopper-journey/tools.mjs': 'a test: finds the programs of PostgreSQL',
  'scripts/test-item-repair-postgres.ts': 'a test: a local database of its own with made-up rows',
};

describe('the text of a database error goes into no log (AGE-2098, INV-2)', () => {
  it('the site writes an error as it is only in the places with a reason', () => {
    expect(SITE.length).toBeGreaterThan(200);
    expect(countIn(SITE)).toEqual(allowedIn(SITE));
  });

  it('every script that works with a database is on the list', () => {
    const using = ['scripts', 'prisma']
      .flatMap(filesOf)
      .filter((name) => DATABASE.test(read(name)));
    expect(using.sort()).toEqual([...SCRIPTS, ...Object.keys(NOT_READ)].sort());
  });

  it('they write an error as it is only in the places with a reason, and leave no open end', () => {
    expect(countIn(SCRIPTS)).toEqual(allowedIn(SCRIPTS));
  });

  it.each([
    "try { a() } catch (error) { console.error('Failed:', error); }",
    'try { a() } catch (reason) { console.warn(`Failed: ${reason}`); }',
    "try { a() } catch (error) { console.log('Failed:', error.message); }",
    "try { a() } catch (error) { console.error('Failed:', { cause: error.cause }); }",
    'try { a() } catch (error) { process.stderr.write(error.message); }',
    'try { a() } catch (error) { console.error(textOf(error)); }',
    'try { a() } catch (error) { const text = error.message; console.error(text); }',
    'try { a() } catch (error) { console.error(error instanceof Error ? error.message : 1); }',
    'try { a() } catch (error) { if (error instanceof Error) console.error(error.message); }',
    "a().catch((error) => { console.error('Failed:', error); });",
    'a().then((code) => code, (error) => { console.error(error); });',
    "function log(error: unknown) { console.error('Failed:', error); }",
    "async function a() { const result = await b(); console.error('Failed:', result.error); }",
  ])('finds the text in %s', (source) =>
    expect(findingsIn(source).map(({ kind }) => kind)).toEqual(['raw'])
  );

  it.each([
    'try { a() } catch (error) { throw new OperatorError(error.message); }',
    'try { a() } catch (error) { throw new Error(`No: ${error}`); }',
  ])('finds a text that is put into another error: %s', (source) =>
    expect(findingsIn(source).map(({ kind }) => kind)).toEqual(['smuggled'])
  );

  it.each([
    // The disconnection comes after the catch, and Node prints its refusal.
    'main().catch(report).finally(() => db.$disconnect());',
    'main().catch(report).finally(async () => { await db.$disconnect(); });',
    'try { a() } catch { b() } finally { await db.$disconnect(); }',
    'const db = new PrismaClient({ adapter });',
    'const adapter = createPrismaPgAdapter();',
    'const db = await openDatabase();',
    'async function main() {} main();',
    'async function main() {} void main();',
    'async function main() {} main().finally(() => 1);',
  ])('finds an end that nothing catches: %s', (source) =>
    expect(findingsIn(source).map(({ kind }) => kind)).toEqual(['open'])
  );

  it.each([
    "try { a() } catch (error) { logFailure('Failed:', error); }",
    "try { a() } catch (error) { console.error('Failed:', { code: safeErrorCode(error) }); }",
    "try { a() } catch (error) { console.error('Failed:', { error: 'text' }); }",
    'try { a() } catch (error) { if (error instanceof OperatorError) console.error(error.message); }',
    'try { a() } catch (error) { console.error(error instanceof UsageError ? error.message : 1); }',
    "try { a() } catch (error) { throw new Error('No', { cause: error }); }",
    'async function main() { const db = new PrismaClient(); await db.$disconnect(); }',
    "async function main() {} main().catch(() => { console.error('Failed'); });",
    "async function main() {} void runDatabaseScript('Failed:', main);",
    'main().catch(report).finally(() => closeDatabase(what, db));',
  ])('lets %s pass', (source) => expect(findingsIn(source)).toEqual([]));
});
