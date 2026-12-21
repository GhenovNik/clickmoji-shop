// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { locales } from '@/i18n/config';

// A tripwire, not a feature test (AGE-1979, FR-11). The search for existing cards was accepted on a
// master without family catalogues, without own Spanish names and without a Spanish interface.
// Whoever brings one of them in must check the cases below and only then change this test.

const CASES = {
  family: [
    'a card of a family catalogue in the search, the product form and the import:',
    'the family owner sees it, a family member sees it, an outsider never does',
  ].join(' '),
  nameEs: 'an own Spanish name that is not in the word groups is found in all three places',
  es: 'Spanish texts of the message keys added by AGE-1979 (listed in its pull request)',
} as const;
type Case = keyof typeof CASES;

/** The mandatory cases that this schema and these languages make possible. */
function openCases(schema: string, languages: readonly string[]): Case[] {
  const code = schema.replace(/\/\/.*$/gm, '');
  const names = [...code.matchAll(/^\s*model\s+(\w+)|@@map\("([^"]+)"\)/gm)].map(
    ([, model, table]) => model ?? table
  );
  const found: Case[] = [];
  if (names.some((name) => /family|household/i.test(name))) found.push('family');
  if (/^\s*nameEs\s/m.test(code)) found.push('nameEs');
  if (languages.includes('es')) found.push('es');
  return found;
}

const schema = readFileSync(join(process.cwd(), 'prisma/schema.prisma'), 'utf8');

describe('what AGE-1979 could not check on master', () => {
  it('is still absent', () => {
    const open = openCases(schema, locales);
    expect(
      open,
      `Check before merging:\n${open.map((one) => `- ${CASES[one]}`).join('\n')}`
    ).toEqual([]);
  });

  it.each([
    [
      'a family table',
      `${schema}\nmodel FamilyMember {\n  id String @id\n}`,
      ['ru', 'en'],
      'family',
    ],
    [
      'a mapped family table',
      `${schema}\nmodel Group {\n  @@map("family_groups")\n}`,
      [],
      'family',
    ],
    ['nameEs', schema.replace(/(\n\s*nameEn\s)/, '\n  nameEs String?$1'), ['ru'], 'nameEs'],
    ['Spanish', schema, ['ru', 'en', 'es'], 'es'],
  ])('trips on %s alone', (_name, changed, languages, expected) => {
    expect(openCases(changed, languages)).toEqual([expected]);
  });

  it('ignores a comment', () => {
    expect(openCases(`${schema}\n// model Family, nameEs\n`, ['en'])).toEqual([]);
  });
});
