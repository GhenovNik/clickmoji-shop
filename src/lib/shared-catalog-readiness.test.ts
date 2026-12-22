// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// A tripwire, not a feature test (AGE-1979, FR-11). The search for existing cards was accepted on a
// master without family catalogues. Whoever brings them in must check the case below and only then
// change this test. The cases of own Spanish names and of the Spanish interface are real tests since
// AGE-2095: spanish-search.integration.test.ts and src/i18n/messages.test.ts.

const CASES = {
  family: [
    'a card of a family catalogue in the search, the product form and the import:',
    'the family owner sees it, a family member sees it, an outsider never does',
  ].join(' '),
} as const;
type Case = keyof typeof CASES;

/** The mandatory cases that this schema makes possible. */
function openCases(schema: string): Case[] {
  const code = schema.replace(/\/\/.*$/gm, '');
  const names = [...code.matchAll(/^\s*model\s+(\w+)|@@map\("([^"]+)"\)/gm)].map(
    ([, model, table]) => model ?? table
  );
  return names.some((name) => /family|household/i.test(name)) ? ['family'] : [];
}

const schema = readFileSync(join(process.cwd(), 'prisma/schema.prisma'), 'utf8');

describe('what AGE-1979 could not check on master', () => {
  it('is still absent', () => {
    const open = openCases(schema);
    expect(
      open,
      `Check before merging:\n${open.map((one) => `- ${CASES[one]}`).join('\n')}`
    ).toEqual([]);
  });

  it.each([
    ['a family table', `${schema}\nmodel FamilyMember {\n  id String @id\n}`],
    ['a mapped family table', `${schema}\nmodel Group {\n  @@map("family_groups")\n}`],
  ])('trips on %s', (_name, changed) => {
    expect(openCases(changed)).toEqual(['family']);
  });

  it('ignores a comment', () => {
    expect(openCases(`${schema}\n// model Family\n`)).toEqual([]);
  });
});
