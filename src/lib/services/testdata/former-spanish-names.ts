import { readdirSync, readFileSync } from 'node:fs';
import { SPANISH_DICTIONARY } from '@/lib/catalog-name';
import { AGE_2039_CATEGORIES } from '../../../../scripts/db-categories';

// catalog-es-b48de444.json is src/i18n/catalog-es.json as it was at commit b48de444, the last one in
// the Spanish of Spain (AGE-2095). It is a frozen copy: `git show b48de444:src/i18n/catalog-es.json`.
const FROZEN = 'src/lib/services/testdata/catalog-es-b48de444.json';

type Row = { ru: string; en: string; es: string };
const pairKey = (ru: string, en: string) => JSON.stringify([ru, en]);

export const frozenDictionary = (): Row[] => JSON.parse(readFileSync(FROZEN, 'utf8'));

/** Every name that differs from the frozen dictionary, with both spellings. */
export function formerSpanishNames(): (Row & { former: string })[] {
  const now = new Map(SPANISH_DICTIONARY.map(({ ru, en, es }) => [pairKey(ru, en), es]));
  return frozenDictionary().flatMap(({ ru, en, es: former }) => {
    const es = now.get(pairKey(ru, en));
    return es === undefined || es === former ? [] : [{ ru, en, former, es }];
  });
}

/** The pairs that name a section of the shop, from the tracked catalogue snapshots. */
export function sectionPairs(): Set<string> {
  const root = 'docs/emoji-batches';
  const files = readdirSync(root).filter((name) => /^catalog-snapshot-.*\.json$/.test(name));
  const sections: { name: string; nameEn: string }[] = files.flatMap(
    (file) => JSON.parse(readFileSync(`${root}/${file}`, 'utf8')).categories
  );
  return new Set(
    [...sections, ...AGE_2039_CATEGORIES].map(({ name, nameEn }) => pairKey(name, nameEn))
  );
}
