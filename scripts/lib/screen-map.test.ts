// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const map = readFileSync(join(process.cwd(), 'docs/screen-map.md'), 'utf8');

/** The address of every page of the application; a folder in round brackets is not part of it. */
const pages = readdirSync(join(process.cwd(), 'src/app'), { recursive: true, encoding: 'utf8' })
  .filter((file) => /(^|\/)page\.(tsx|ts|jsx|js)$/.test(file))
  .map(
    (file) =>
      `/${file
        .split('/')
        .slice(0, -1)
        .filter((part) => !/^\(.*\)$/.test(part))
        .join('/')}`
  )
  .sort();

/** The first cell of each table row that is an address. */
const mapped = (text: string) =>
  [...text.matchAll(/^\|\s*`(\/[^`]*)`\s*\|/gm)].map(([, page]) => page).sort();

describe('docs/screen-map.md', () => {
  it('has one row for every page of the application and none for a page that is gone', () => {
    expect(pages.length).toBeGreaterThan(10);
    expect(mapped(map)).toEqual(pages);
  });

  it('misses a removed row and sees an extra one', () => {
    for (const page of pages) {
      const rows = map.split('\n');
      const at = rows.findIndex((row) => row.startsWith(`| \`${page}\` `));
      expect(mapped(rows.toSpliced(at, 1).join('\n')), page).not.toEqual(pages);
      expect(mapped(rows.toSpliced(at, 0, rows[at]).join('\n')), page).not.toEqual(pages);
    }
  });
});
