// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const owner = 'src/lib/services/google-ai-access.ts';
const provider = '@google/genai';
const keys = new Set(['GOOGLE_GENAI_API_KEY', 'GEMINI_API_KEY']);
const sdkPackage = (node?: ts.Node) =>
  node !== undefined &&
  ts.isStringLiteralLike(node) &&
  (node.text === provider || node.text.startsWith(provider + '/'));

function violations(file: string, source: string) {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function report(node: ts.Node, name: string) {
    const { line } = syntax.getLineAndCharacterOfPosition(node.getStart());
    found.push(`${file}:${line + 1} ${name}`);
  }
  function visit(node: ts.Node) {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && keys.has(node.text)) {
      report(node, node.text);
    }
    if (ts.isImportDeclaration(node) && sdkPackage(node.moduleSpecifier)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (
        !clause?.isTypeOnly &&
        (!bindings ||
          clause.name ||
          ts.isNamespaceImport(bindings) ||
          bindings.elements.some(
            (item) => !item.isTypeOnly && (item.propertyName ?? item.name).text === 'GoogleGenAI'
          ))
      ) {
        report(node, provider);
      }
    }
    if (
      (ts.isExportDeclaration(node) && sdkPackage(node.moduleSpecifier) && !node.isTypeOnly) ||
      (ts.isExternalModuleReference(node) &&
        sdkPackage(node.expression) &&
        ts.isImportEqualsDeclaration(node.parent) &&
        !node.parent.isTypeOnly) ||
      (ts.isCallExpression(node) &&
        sdkPackage(node.arguments[0]) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) ||
      (ts.isNewExpression(node) &&
        /(?:^|[.\x27"])GoogleGenAI(?:[\x27"]\])?$/.test(node.expression.getText()))
    ) {
      report(node, 'GoogleGenAI');
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  return found;
}

it('keeps Google model credentials and SDK construction in one server module', () => {
  const roots = ['src', 'scripts'];
  const files = roots.flatMap((root) =>
    ts.sys.readDirectory(root, [
      '.ts',
      '.tsx',
      '.js',
      '.mjs',
      '.cjs',
      '.jsx',
      '.mts',
      '.cts',
      '.sh',
    ])
  );
  expect(files).toContain(owner);
  const results = files.flatMap((file) => {
    if (
      resolve(file) === resolve(owner) ||
      /^(src\/test|scripts\/test)\//.test(file) ||
      /(?:^|[/.])(?:test|spec)(?:[.-]|$)/.test(file)
    ) {
      return [];
    }
    const source = readFileSync(file, 'utf8');
    if (file.endsWith('.sh')) {
      // Shell `unset NAME` only removes an inherited credential from the child environment.
      const clean = source.replace(/^\s*unset (?:GOOGLE_GENAI_API_KEY|GEMINI_API_KEY)\s*$/gm, '');
      return /\b(?:GOOGLE_GENAI_API_KEY|GEMINI_API_KEY)\b/.test(clean) ? [file] : [];
    }
    return violations(file, source);
  });
  expect(results).toEqual([]);
});

it.each([
  "import { GoogleGenAI as Aliased } from '@google/genai';",
  "const { GoogleGenAI: Aliased } = await import('@google/genai');",
  "const sdk = require('@google/genai');",
  'const { GOOGLE_GENAI_API_KEY: key } = process.env;',
  "const key = process.env['GEMINI_API_KEY'];",
  'const client = new sdk.GoogleGenAI();',
])('rejects %s', (source) => {
  expect(violations('src/violation.ts', source)).toHaveLength(1);
});

it('allows both forms of type import', () => {
  expect(
    violations(
      'src/types.ts',
      "import type { GoogleGenAI } from '@google/genai'; import { type GoogleGenAI as SDK } from '@google/genai';"
    )
  ).toEqual([]);
});
