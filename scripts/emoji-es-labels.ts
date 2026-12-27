import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import catalog from '../src/i18n/catalog-es.json' with { type: 'json' };

const wave2 = 'age-1465-nb3-wave2.p3rOOnCP';
const wave3 = 'age-1465-nb3-wave3.IHNiAc0Z';
// Only the refreshed manifests define membership. Wave 3 owns both sets of original chats.
const kits = [
  { folder: 'age-1465-nb3-full.btq4qP6v', source: undefined, sheets: 6, count: 54 },
  { folder: wave2, source: wave2, sheets: 25, count: 224 },
  { folder: 'age-1465-nb3-wave3.refresh-2039-2bab52ae', source: wave3, sheets: 21, count: 182 },
  { folder: 'age-2039-new-categories.refresh-2bab52ae', source: wave3, sheets: 3, count: 21 },
];
const header = 'batch\tcell\tru\ten\tes\tlabel';
type Entry = {
  batch: string;
  kind: string;
  cells: { cell: number; name: string; nameEn: string }[];
};
type Label = { cell: number; ru: string; en: string; es: string; label: string };
export type EsSheet = { batch: string; folder: string; source: string; cells: Label[] };

export function esDirectory(dir: string) {
  const path = join(dir, 'age-1465-es');
  if (existsSync(path) && !lstatSync(path).isDirectory())
    throw new Error('Expected a real ES directory');
  return path;
}

function readTsv(path: string, columns: string[]) {
  const [first, ...lines] = readFileSync(path, 'utf8')
    .replace(/\r?\n$/, '')
    .split(/\r?\n/);
  const names = first.split('\t');
  if (new Set(names).size !== names.length || columns.some((key) => !names.includes(key)))
    throw new Error(`Invalid header in ${path}`);
  const data = new Map<string, Record<string, string>>();
  for (const line of lines) {
    const values = line.split('\t');
    const row = Object.fromEntries(names.map((key, i) => [key, values[i]]));
    const key = `${row.batch}:${row.cell}`;
    if (names.length !== values.length || data.has(key) || columns.some((col) => !row[col]?.trim()))
      throw new Error(`Invalid or duplicate row ${key} in ${path}`);
    data.set(key, row);
  }
  return data;
}

// Join on physical position AND both original names. Never compact a hole (text-710:1).
export function esSheets(dir: string, mode: 'build' | 'read'): EsSheet[] {
  const out = esDirectory(dir);
  const selected =
    mode === 'read' ? readTsv(join(out, 'labels.tsv'), header.split('\t')) : undefined;
  const overrides = join(out, 'short-labels.json');
  const short = new Map<string, string>(
    mode === 'build' && existsSync(overrides)
      ? Object.entries(JSON.parse(readFileSync(overrides, 'utf8')))
      : []
  );
  const base = new Map(catalog.map((row) => [`${row.ru}\t${row.en}`, row.es]));
  const pending = [wave2, wave3].map((folder) =>
    readTsv(join(dir, folder, 'ES-labels-pending.tsv'), ['batch', 'cell', 'ru', 'en', 'es'])
  );
  const sheets = new Map<string, EsSheet>();
  for (const kit of kits) {
    const folder = join(dir, kit.folder);
    const entries = (
      JSON.parse(readFileSync(join(folder, 'import-manifest.json'), 'utf8')) as Entry[]
    ).filter((e) => e.kind === 'text');
    let count = 0;
    for (const { batch, cells } of entries) {
      if (!/^text-\d{3}$/.test(batch) || sheets.has(batch) || !cells.length)
        throw new Error(`Invalid sheet ${batch}`);
      const sheet: EsSheet = {
        batch,
        folder,
        source: join(dir, kit.source ?? kit.folder),
        cells: [],
      };
      sheets.set(batch, sheet);
      for (const { cell, name: ru, nameEn: en } of cells) {
        const key = `${batch}:${cell}`;
        if (
          !Number.isInteger(cell) ||
          cell < 1 ||
          cell > 9 ||
          sheet.cells.some((c) => c.cell === cell) ||
          key === 'text-710:1' ||
          ru === 'Ржаной хлеб'
        )
          throw new Error(`Invalid or excluded cell ${key}`);
        let es = base.get(`${ru}\t${en}`);
        if (kit.source) {
          const translations = pending[kit.source === wave2 ? 0 : 1];
          const row = translations.get(key);
          if (!row || row.ru !== ru || row.en !== en)
            throw new Error(`Translation mismatch at ${key}`);
          es = row.es;
          translations.delete(key);
        }
        const saved = selected?.get(key);
        if (selected && (!saved || saved.ru !== ru || saved.en !== en || saved.es !== es))
          throw new Error(`Label mismatch at ${key}`);
        selected?.delete(key);
        if (!es || [ru, en, es].some((s) => !s.trim() || /[\t\r\n]/.test(s)))
          throw new Error(`Missing name at ${key}`);
        const label = saved?.label ?? short.get(es) ?? es;
        if (
          typeof label !== 'string' ||
          !label.trim() ||
          label !== label.trim() ||
          label.length > 28 ||
          /[\t\r\n"]/.test(label)
        )
          throw new Error(`Invalid or long label at ${key}; check short-labels.json`);
        sheet.cells.push({ cell, ru, en, es, label });
        count++;
      }
    }
    if (entries.length !== kit.sheets || count !== kit.count)
      throw new Error(`${kit.folder}: unexpected sheet or cell count`);
  }
  if (pending.some((rows) => rows.size) || selected?.size) throw new Error('Unmatched ES rows');
  return [...sheets.values()];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--dir'))
    throw new Error('Usage: emoji-es-labels.ts [--dir batches-root]');
  const dir = resolve(args[1] ?? join(homedir(), 'Projects/clickmoji-batches'));
  const sheets = esSheets(dir, 'build');
  const lines = sheets.flatMap(({ batch, cells }) =>
    cells.map(({ cell, ru, en, es, label }) => [batch, cell, ru, en, es, label].join('\t'))
  );
  const out = esDirectory(dir);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const path = join(out, 'labels.tsv');
  const text = [header, ...lines, ''].join('\n');
  if (!existsSync(path)) writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
  else if (readFileSync(path, 'utf8') !== text)
    throw new Error('Refusing to overwrite edited labels.tsv');
  console.log(`${path}: ${sheets.length} sheets, ${lines.length} labels`);
}
