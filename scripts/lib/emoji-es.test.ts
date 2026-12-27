// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Content, GenerateContentResponse } from '@google/genai';
import sharp from 'sharp';
import catalog from '../../src/i18n/catalog-es.json';
import { parseArgs, run, type Generator } from '../emoji-generate-batches';

const base = 'age-1465-nb3-full.btq4qP6v';
const second = 'age-1465-nb3-wave2.p3rOOnCP';
const third = 'age-1465-nb3-wave3.IHNiAc0Z';
const refresh = 'age-1465-nb3-wave3.refresh-2039-2bab52ae';
const sections = 'age-2039-new-categories.refresh-2bab52ae';
const model = 'gemini-nano-banana-3';
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const header = 'batch\tcell\tru\ten\tes\tlabel';
let dir: string;
let out: string;
let rows: string[][];
let generator: ReturnType<typeof vi.fn<Generator>>;

// A full-sized inventory, without any operator files. In particular 710 starts at cell 2.
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'es-labels-'));
  out = join(dir, 'age-1465-es');
  mkdirSync(out);
  rows = [];
  const pending = ['batch\tcell\tgroup\tru\ten\tes\tpriority'];
  const series = (first: number, count: number) =>
    Array.from({ length: count }, (_, i) => first + i);
  function kit(folder: string, ids: number[]) {
    mkdirSync(join(dir, folder, 'import-sheets'), { recursive: true });
    const manifest = ids.map((id) => {
      const batch = `text-${id}`;
      const cells = series(1, id === 525 ? 8 : [721, 724].includes(id) ? 3 : 9)
        .filter((cell) => id !== 710 || cell !== 1)
        .map((cell) => {
          const { ru, en, es } =
            folder === base
              ? catalog[rows.length]
              : { ru: `Имя ${id}-${cell}`, en: `Name ${id}-${cell}`, es: `Piña ${id}-${cell}` };
          rows.push([batch, String(cell), ru, en, es, es]);
          if (folder !== base) pending.push([batch, cell, 'group', ru, en, es, '1'].join('\t'));
          return { cell, name: ru, nameEn: en };
        });
      return { batch, kind: 'text', cells };
    });
    writeFileSync(
      join(dir, folder, 'import-manifest.json'),
      JSON.stringify([...manifest, { kind: 'universal', batch: 'batch-001' }])
    );
  }
  kit(base, [301, ...series(201, 5)]);
  kit(second, series(501, 25));
  writeFileSync(join(dir, second, 'ES-labels-pending.tsv'), pending.join('\n'));
  pending.splice(1);
  kit(refresh, series(701, 21));
  kit(sections, series(722, 3));
  mkdirSync(join(dir, third));
  writeFileSync(
    join(dir, third, 'ES-labels-pending.tsv'),
    [pending[0], ...pending.slice(1).reverse()].join('\n')
  );
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  generator = vi.fn<Generator>(
    async () =>
      ({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }],
            },
          },
        ],
      }) as GenerateContentResponse
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function labels() {
  writeFileSync(
    join(out, 'labels.tsv'),
    [header, ...rows.map((r) => r.join('\t'))].join('\n') + '\n'
  );
}
function options(id?: string) {
  return parseArgs(['--dir', dir, '--locale', 'es', ...(id ? ['--only', id, '--execute'] : [])]);
}
async function history(id = 'text-705') {
  labels();
  const folder = join(dir, third, 'attempts', id, '1', '.emoji-generate-private');
  const plan = join(dir, third, 'plan/batches');
  mkdirSync(folder, { recursive: true });
  mkdirSync(plan, { recursive: true });
  const prompts = ['Original RU', 'Original EN'];
  writeFileSync(
    join(plan, `${id}.md`),
    ['Русская версия', 'Английская версия (в том же чате)']
      .map((name, i) => [`## ${name}`, '', '```text', prompts[i], '```'].join('\n'))
      .join('\n')
  );
  const refs = ['zucchini', 'lentils', 'honey', 'kefir'].map((name) =>
    readFileSync(`docs/emoji-batches/style-refs/${name}.webp`)
  );
  const fingerprint = sha(JSON.stringify({ model, prompts, refs: refs.map(sha) }));
  const contents: Content[] = [];
  const state: Record<string, unknown> = { id, version: 1, fingerprint, phase: 'done', contents };
  const files = [join(folder, `${id}.json`)];
  for (const [i, lang] of ['ru', 'en'].entries()) {
    const image = await sharp({
      create: { width: 4, height: 4, channels: 3, background: i ? 'green' : 'blue' },
    })
      .png()
      .toBuffer();
    const jpeg = await sharp(image).jpeg({ quality: 95 }).toBuffer();
    contents.push(
      {
        role: 'user',
        parts: [
          { text: prompts[i] },
          ...(i
            ? []
            : refs.map((r) => ({
                inlineData: { data: r.toString('base64'), mimeType: 'image/webp' },
              }))),
        ],
      },
      {
        role: 'model',
        parts: [
          {
            thoughtSignature: 'keep',
            inlineData: { data: image.toString('base64'), mimeType: 'image/png' },
          },
        ],
      }
    );
    state[lang] = jpeg.toString('base64');
    state[`${lang}Hash`] = sha(jpeg);
    const file = join(dir, refresh, 'import-sheets', `${id}${i ? '-en' : ''}.jpg`);
    files.push(file);
    writeFileSync(file, jpeg);
  }
  writeFileSync(files[0], JSON.stringify(state));
  return { files, contents };
}

describe('AGE-1465 ES', () => {
  it('AC-1 joins 54/224/182/21, exactly the accepted cells and translations', () => {
    writeFileSync(join(out, 'short-labels.json'), JSON.stringify({ 'Piña 705-1': 'Piña' }));
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/emoji-es-labels.ts', '--dir', dir]);
    const [first, ...lines] = readFileSync(join(out, 'labels.tsv'), 'utf8').trimEnd().split('\n');
    expect(first).toBe(header);
    expect(lines).toHaveLength(481);
    const actual = lines.map((line) => line.split('\t'));
    expect(actual.map((r) => r.slice(0, 5))).toEqual(rows.map((r) => r.slice(0, 5)));
    expect(actual.every((r) => r.length === 6 && r.every((s) => s.trim()))).toBe(true);
    expect(actual.find(([id]) => id === 'text-705')?.[5]).toBe('Piña');
    expect(
      [
        [201, 301],
        [501, 525],
        [701, 721],
        [722, 724],
      ].map(
        ([a, b]) =>
          actual.filter(([id]) => Number(id.slice(5)) >= a && Number(id.slice(5)) <= b).length
      )
    ).toEqual([54, 224, 182, 21]);
  });
  it.each(['duplicate', 'missing', 'wrong name', 'empty label'])(
    'AC-1 rejects %s before payment',
    async (fault) => {
      if (fault === 'duplicate') rows.push(rows[0]);
      if (fault === 'missing') rows.pop();
      if (fault === 'wrong name') rows[0][3] = 'Another product';
      if (fault === 'empty label') rows[0][5] = ' ';
      labels();
      await expect(run(options('text-705'), generator)).rejects.toThrow(/row|mismatch/);
      expect(generator).not.toHaveBeenCalled();
    }
  );
  it('AC-2 accepts the original fingerprint, appends one ES turn and preserves source bytes', async () => {
    rows.find(([id]) => id === 'text-705')![5] = 'Café con piña';
    const { files, contents } = await history();
    const hashes = () => files.map((f) => sha(readFileSync(f)));
    const before = hashes();
    await run(options('text-705'), generator);
    expect(hashes()).toEqual(before);
    expect(generator).toHaveBeenCalledTimes(1);
    const request = generator.mock.calls[0][0];
    expect(request.model).toBe(model);
    expect(request.config?.httpOptions?.retryOptions?.attempts).toBe(1);
    const turns = request.contents as Content[];
    expect(turns.slice(0, 4)).toEqual(contents);
    expect(turns).toHaveLength(5);
    expect(turns[4].parts?.[0].text).toMatch(/no faces/i);
    expect(turns[4].parts?.[0].text).toContain('Café con piña');
    expect((await sharp(join(out, 'text-705-es.jpg')).metadata()).format).toBe('jpeg');
    expect(readdirSync(join(out, '.emoji-generate-private'))).toContain('text-705-es.json');
  });
  it.each(['fingerprint', 'phase'])('AC-2 refuses changed source %s', async (field) => {
    const { files } = await history();
    const state = JSON.parse(readFileSync(files[0], 'utf8'));
    state[field] = 'changed';
    writeFileSync(files[0], JSON.stringify(state));
    await expect(run(options('text-705'), generator)).rejects.toThrow(/source conversation/);
    expect(generator).not.toHaveBeenCalled();
  });
  it.each([1, 2])('AC-3 refuses a replaced sheet %i before the first request', async (index) => {
    const { files } = await history();
    writeFileSync(files[index], 'other sheet');
    await expect(run(options('text-705'), generator)).rejects.toThrow(/RU|EN/);
    expect(generator).not.toHaveBeenCalled();
  });
  it('AC-3 pins even the pair without history (301)', async () => {
    labels();
    for (const suffix of ['', '-en'])
      writeFileSync(join(dir, base, `import-sheets/text-301${suffix}.jpg`), 'other sheet');
    await expect(run(options('text-301'), generator)).rejects.toThrow(/RU|EN/);
    expect(generator).not.toHaveBeenCalled();
  });
  it('AC-4 reuses a saved answer after interrupted publication and keeps the sparse grid', async () => {
    await history('text-710');
    const path = join(out, 'text-710-es.jpg');
    const fake = generator.getMockImplementation()!;
    generator.mockImplementationOnce(async (request) => {
      writeFileSync(path, 'concurrent file');
      return fake(request);
    });
    await expect(run(options('text-710'), generator)).rejects.toThrow(/refusing/);
    expect(readFileSync(path, 'utf8')).toBe('concurrent file');
    rmSync(path);
    await run(options('text-710'), generator);
    await run(options('text-710'), generator);
    expect(generator).toHaveBeenCalledTimes(1);
    expect((generator.mock.calls[0][0].contents as Content[])[4].parts?.[0].text).toContain(
      '1) blank; 2) "Piña 710-2"'
    );
    expect((await sharp(path).metadata()).format).toBe('jpeg');
  });
  it('AC-4 refuses an ambiguous pending attempt', async () => {
    await history();
    generator.mockRejectedValueOnce(new Error('timeout'));
    await expect(run(options('text-705'), generator)).rejects.toThrow('timeout');
    await expect(run(options('text-705'), generator)).rejects.toThrow(/pending/);
    expect(generator).toHaveBeenCalledTimes(1);
  });
  it('AC-4 never buys a second answer when a label changes', async () => {
    await history();
    await run(options('text-705'), generator);
    rows.find(([id]) => id === 'text-705')![5] = 'Otra etiqueta';
    labels();
    await expect(run(options('text-705'), generator)).rejects.toThrow(/request changed/);
    expect(generator).toHaveBeenCalledTimes(1);
  });
  it('AC-5 checks a named pilot for free without writing state', async () => {
    await history('text-707');
    const logs: string[] = [];
    await run(
      parseArgs(['--dir', dir, '--locale', 'es', '--only', 'text-707']),
      generator,
      (line) => logs.push(line)
    );
    expect(logs.join('\n')).toContain('$0.0336');
    expect(logs.join('\n')).toContain('text-707-es: generate (9 labels)');
    expect(generator).not.toHaveBeenCalled();
    expect(readdirSync(out)).toEqual(['labels.tsv']);
  });
  it('AC-5 defaults to a free 55-sheet estimate and refuses unscoped payment', async () => {
    labels();
    const logs: string[] = [];
    await run(options(), generator, (line) => logs.push(line));
    expect(logs.join('\n')).toMatch(/55.*\$1\.8480/);
    await expect(run({ ...options(), execute: true }, generator)).rejects.toThrow(/--only/);
    expect(generator).not.toHaveBeenCalled();
    expect(readdirSync(out)).toEqual(['labels.tsv']);
  });
});
