import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import type { Content, GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import { decodeGeneratedImage } from '../src/lib/services/emoji-image-format';
import { esDirectory, esSheets, type EsSheet } from './emoji-es-labels';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BATCHES = join(ROOT, 'docs/emoji-batches');
const MODEL = 'gemini-nano-banana-2.1';
// The accepted AGE-1465 chats were made with this model, not today's RU/EN default.
const ES_MODEL = 'gemini-nano-banana-3';
const REFS = ['zucchini.webp', 'lentils.webp', 'honey.webp', 'kefir.webp'];
const EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];

type Entry = { batch: string; kind: 'universal' | 'text' };
type State = {
  version: 1;
  id: string;
  fingerprint: string;
  phase: 'ru-pending' | 'ru-ready' | 'en-pending' | 'en-ready' | 'done';
  contents?: Content[];
  ru?: string;
  en?: string;
  ruHash?: string;
  enHash?: string;
};
export type Generator = (request: GenerateContentParameters) => Promise<GenerateContentResponse>;
type BatchGenerator = Generator | { prepare: () => Promise<Generator> };
export type Options = {
  execute: boolean;
  dir: string;
  only?: string[];
  limit?: number;
  locale?: 'es';
};
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function parseArgs(args: string[]): Options {
  const result: Options = { execute: false, dir: join(homedir(), 'Projects/clickmoji-batches') };
  let mode = '';
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--execute' || flag === '--dry-run') {
      if (mode) throw new Error('Specify exactly one execution mode');
      mode = flag;
      result.execute = flag === '--execute';
    } else if (flag === '--locale') {
      if (result.locale || args[++i] !== 'es') throw new Error('Expected --locale es');
      result.locale = 'es';
    } else if (flag === '--only' || flag === '--limit' || flag === '--dir') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
      if (flag === '--only') {
        result.only = value.split(',');
        if (
          result.only.some((id) => !/^(batch|text)-\d{3}$/.test(id)) ||
          new Set(result.only).size !== result.only.length
        )
          throw new Error('Invalid --only');
      } else if (flag === '--limit') {
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
          throw new Error('Invalid --limit');
        result.limit = Number(value);
      } else result.dir = resolve(value);
    } else throw new Error(`Unknown option: ${flag}`);
  }
  return result;
}

export function parsePrompts(markdown: string, kind: Entry['kind']): string[] {
  const sections = [...markdown.matchAll(/^## ([^\n]+)\s*\n\s*```text\s*\n([\s\S]*?)\n```/gm)];
  const names =
    kind === 'text' ? ['Русская версия', 'Английская версия (в том же чате)'] : ['Промпт'];
  return names.map((name) => {
    const matches = sections.filter((m) => m[1].trim() === name);
    if (matches.length !== 1 || !matches[0][2].trim())
      throw new Error(`Missing or duplicate prompt: ${name}`);
    return matches[0][2];
  });
}

function existing(dir: string, id: string) {
  return EXTENSIONS.map((ext) => join(dir, id + ext)).filter(existsSync);
}
function saveState(path: string, state: State | EsState) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}
async function jpeg(png: Buffer) {
  return sharp(png, { failOn: 'error' })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 95 })
    .toBuffer();
}
async function generateBatchImage(generator: Generator, contents: Content[]) {
  return checkedModelImage(await requestImage(generator, contents, MODEL));
}

async function requestImage(generator: Generator, contents: Content[], model: string) {
  const response = await generator({
    model,
    contents,
    config: {
      ...(model === ES_MODEL && { httpOptions: { retryOptions: { attempts: 1 } } }),
      responseModalities: ['TEXT', 'IMAGE'],
      candidateCount: 1,
      imageConfig: { aspectRatio: '1:1', imageSize: '1K' },
    },
  });
  const candidate = response.candidates?.[0];
  if (
    response.candidates?.length !== 1 ||
    candidate?.finishReason !== 'STOP' ||
    !candidate.content?.parts?.length
  )
    throw new Error('Generation did not complete successfully');
  return candidate.content;
}

async function checkedModelImage(content: Content) {
  if (!Array.isArray(content.parts) || content.parts.some((p) => !p || p.fileData)) {
    throw new Error('Invalid model image parts');
  }
  const images = content.parts.filter((p) => p.inlineData && !p.thought);
  const inline = images[0]?.inlineData;
  if (images.length !== 1 || !inline) throw new Error('Expected exactly one image in response');
  const { png, detectedFormat } = await decodeGeneratedImage(inline.data, inline.mimeType);
  // Replay the original model bytes and thought signatures for EN, not the flattened export.
  const parts = content.parts.map((part) =>
    part === images[0]
      ? { ...part, inlineData: { ...inline, mimeType: `image/${detectedFormat}` } }
      : part
  );
  return { model: { ...content, role: 'model', parts }, png };
}

/** The only way a saved state becomes work: every model answer in it passes the shared decoder. */
async function checkedState(state: State, kind: Entry['kind']): Promise<State> {
  // [user, model] after RU, [user, model, user, model] after EN. No other phase can continue.
  const turns =
    state.phase === 'ru-ready' ? 2 : state.phase === 'en-ready' && kind === 'text' ? 4 : 0;
  const history = state.contents;
  if (
    !turns ||
    !Array.isArray(history) ||
    history.length !== turns ||
    history.some((turn, i) => turn?.role !== (i % 2 ? 'model' : 'user'))
  )
    throw new Error(`${state.id}: invalid saved conversation history`);
  const contents: Content[] = [];
  for (const turn of history)
    contents.push(turn.role === 'model' ? (await checkedModelImage(turn)).model : turn);
  return { ...state, contents };
}

async function output(dir: string, id: string, data: Buffer, expectedHash?: string) {
  const found = existing(dir, id);
  if (found.length) {
    if (found.length !== 1 || !expectedHash || hash(readFileSync(found[0])) !== expectedHash)
      throw new Error(`${id}: existing image is not the saved generated image; refusing`);
    return;
  }
  // Publish only a complete file, without ever replacing a concurrently created destination.
  // The temporary file is in the same directory so the hard link is atomic on one filesystem.
  const tmp = join(dir, `.emoji-generate-${randomUUID()}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, data);
      const written = readFileSync(tmp);
      if (!written.equals(data)) throw new Error(`${id}: incomplete image write`);
      const image = sharp(written, { failOn: 'warning' });
      if ((await image.metadata()).format !== 'jpeg') throw new Error(`${id}: invalid JPEG`);
      await image.raw().toBuffer();
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, join(dir, `${id}.jpg`));
  } finally {
    rmSync(tmp, { force: true });
  }
}

// No private chat exists for text-301. Pin both accepted exports independently of the input directory.
const text301 = {
  ruHash: 'cf261c88bc5d0f6f94f225bf3e1754bc47af30fe151350d640b2bb9f087c5e56',
  enHash: '6c6cd20cb5c15185eeb0e8418d4a6593e4fb752e7c8dd7d140b306cedbc10d16',
};

async function spanishRequest({ batch, folder, source, cells }: EsSheet): Promise<Content[]> {
  const ru = readFileSync(join(folder, 'import-sheets', `${batch}.jpg`));
  const en = readFileSync(join(folder, 'import-sheets', `${batch}-en.jpg`));
  const state: State | undefined =
    batch === 'text-301'
      ? undefined
      : JSON.parse(
          readFileSync(
            join(source, 'attempts', batch, '1', '.emoji-generate-private', `${batch}.json`),
            'utf8'
          )
        );
  if (batch !== 'text-301' && !state) throw new Error(`${batch}: missing source conversation`);
  const expected = state ?? text301;
  if (hash(ru) !== expected.ruHash) throw new Error(`${batch}: RU differs from accepted image`);
  if (hash(en) !== expected.enHash) throw new Error(`${batch}: EN differs from accepted image`);
  const labels = Array.from({ length: 9 }, (_, i) => {
    const item = cells.find((c) => c.cell === i + 1);
    return `${i + 1}) ${item ? JSON.stringify(item.label) : 'blank'}`;
  });
  const text = [
    'Reproduce the English sheet exactly: same products, drawings, scale, colours, layout and white background.',
    'No faces, eyes, mouths or mascots, even on packaging.',
    'Replace only the package labels with Mexican Spanish. Copy accents and ñ exactly.',
    'No extra text, quotation marks, cell numbers or logos. Use a 3 by 3 grid in reading order.',
    'Leave every blank cell completely white, even if previously occupied.',
    labels.join('; '),
  ].join('\n');
  if (!state)
    return [
      {
        role: 'user',
        parts: [{ text }, { inlineData: { mimeType: 'image/jpeg', data: en.toString('base64') } }],
      },
    ];

  const prompts = parsePrompts(
    readFileSync(join(source, 'plan/batches', `${batch}.md`), 'utf8'),
    'text'
  );
  const refs = REFS.map((ref) => readFileSync(join(BATCHES, 'style-refs', ref)));
  const fingerprint = hash(JSON.stringify({ model: ES_MODEL, prompts, refs: refs.map(hash) }));
  if (
    state.version !== 1 ||
    state.id !== batch ||
    state.phase !== 'done' ||
    state.fingerprint !== fingerprint
  )
    throw new Error(`${batch}: incomplete or changed source conversation`);
  const history = state.contents;
  if (
    !Array.isArray(history) ||
    history.length !== 4 ||
    history.some((turn, i) => turn?.role !== (i % 2 ? 'model' : 'user'))
  )
    throw new Error(`${batch}: invalid source history`);
  const originalRefs = history[0].parts?.slice(1);
  if (
    history[0].parts?.[0]?.text !== prompts[0] ||
    history[2].parts?.length !== 1 ||
    history[2].parts[0].text !== prompts[1] ||
    originalRefs?.length !== refs.length ||
    refs.some((ref, i) => originalRefs[i].inlineData?.data !== ref.toString('base64'))
  )
    throw new Error(`${batch}: source prompts or references changed`);
  for (const [index, accepted] of [
    [1, ru],
    [3, en],
  ] as const) {
    const { png } = await checkedModelImage(history[index]);
    if (!(await jpeg(png)).equals(accepted))
      throw new Error(`${batch}: saved answer differs from accepted image`);
  }
  return [...history, { role: 'user', parts: [{ text }] }];
}

type EsState = { version: 1; id: string; requestHash: string } & (
  { phase: 'es-pending' } | { phase: 'es-ready'; answer: Content; answerHash: string }
);

async function runSpanish(
  options: Options,
  generator: BatchGenerator | undefined,
  log: (message: string) => void
) {
  if (options.execute && options.only?.length !== 1)
    throw new Error('ES execution requires --only with one sheet');
  const dir = esDirectory(options.dir);
  const privateDir = join(dir, '.emoji-generate-private');
  if (existsSync(privateDir) && !lstatSync(privateDir).isDirectory())
    throw new Error('Expected a real private directory');
  const sheets = esSheets(options.dir, 'read').filter(
    (s) => !options.only || options.only.includes(s.batch)
  );
  if (options.only && sheets.length !== options.only.length)
    throw new Error('Unknown ES batch in --only');
  const jobs = sheets.slice(0, options.limit).map((sheet) => {
    const id = `${sheet.batch}-es`;
    const path = join(privateDir, `${id}.json`);
    const tracked = existsSync(path);
    const saved: EsState | undefined = tracked ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
    if (saved?.phase === 'es-pending')
      throw new Error(`${id}: pending payment; inspect before retrying`);
    if (
      tracked &&
      (saved?.version !== 1 ||
        saved.id !== id ||
        saved.phase !== 'es-ready' ||
        saved.answerHash !== hash(JSON.stringify(saved.answer)))
    )
      throw new Error(`${id}: invalid ES state`);
    if (!saved && existing(dir, id).length) throw new Error(`${id}: untracked ES image; refusing`);
    return { sheet, id, path, saved };
  });
  const requests = jobs.filter((job) => !job.saved).length;
  log(
    `ES sheets: ${jobs.length}; planned requests: ${requests}; image-output estimate $${(requests * 0.0336).toFixed(4)} (historical, excludes input and thinking; not a cap)`
  );
  // A full inventory is a cheap estimate. A named preview also verifies the actual chat and both images.
  if (!options.only) return;
  for (const { sheet, id, path, saved } of jobs) {
    const contents = await spanishRequest(sheet);
    const requestHash = hash(JSON.stringify({ model: ES_MODEL, contents }));
    if (saved && saved.requestHash !== requestHash)
      throw new Error(`${id}: request changed; refusing`);
    log(`${id}: ${saved ? 'reuse' : 'generate'} (${sheet.cells.length} labels)`);
    if (!options.execute) continue;
    let state = saved;
    if (!state) {
      if (!generator) throw new Error('Generator required for --execute');
      mkdirSync(privateDir, { recursive: true, mode: 0o700 });
      if (!lstatSync(privateDir).isDirectory())
        throw new Error('Expected a real private directory');
      chmodSync(privateDir, 0o700);
      const send = typeof generator === 'function' ? generator : await generator.prepare();
      // Exclusive claim before payment. An ambiguous attempt must never be retried automatically.
      const pending = { version: 1, id, requestHash, phase: 'es-pending' } as const;
      writeFileSync(path, JSON.stringify(pending), { flag: 'wx', mode: 0o600, flush: true });
      const answer = await requestImage(send, contents, ES_MODEL);
      state = { ...pending, phase: 'es-ready', answer, answerHash: hash(JSON.stringify(answer)) };
      saveState(path, state); // Persist the answer before even trying to decode or publish it.
    }
    if (state.phase !== 'es-ready') throw new Error(`${id}: pending`);
    const data = await jpeg((await checkedModelImage(state.answer)).png);
    await output(dir, id, data, hash(data));
    log(`${id}: saved`);
  }
}

/** Injection point: generator is only called in execute mode. No automatic retries. */
export async function run(
  options: Options,
  generator?: BatchGenerator,
  log: (message: string) => void = console.log
) {
  if (options.locale === 'es') return runSpanish(options, generator, log);
  const manifest = JSON.parse(readFileSync(join(BATCHES, 'manifest.json'), 'utf8')) as Entry[];
  let entries = manifest.filter((entry) => !options.only || options.only.includes(entry.batch));
  if (options.only && entries.length !== options.only.length)
    throw new Error('Unknown batch in --only');
  const refs = REFS.map((ref) => readFileSync(join(BATCHES, 'style-refs', ref)));
  const jobs = entries.map((entry) => {
    if (!/^(batch|text)-\d{3}$/.test(entry.batch) || !['text', 'universal'].includes(entry.kind))
      throw new Error('Invalid manifest entry');
    const prompts = parsePrompts(
      readFileSync(join(BATCHES, 'batches', `${entry.batch}.md`), 'utf8'),
      entry.kind
    );
    const fingerprint = hash(JSON.stringify({ model: MODEL, prompts, refs: refs.map(hash) }));
    const ru = existing(options.dir, entry.batch);
    const en = existing(options.dir, `${entry.batch}-en`);
    const path = join(options.dir, '.emoji-generate-private', `${entry.batch}.json`);
    const state = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as State) : undefined;
    if (
      state &&
      (state.version !== 1 || state.id !== entry.batch || state.fingerprint !== fingerprint)
    )
      throw new Error(`${entry.batch}: state or prompts changed; refusing`);
    if (ru.length > 1 || en.length > 1)
      throw new Error(`${entry.batch}: multiple image files for same version`);
    if (state && ru.length && (!state.ruHash || hash(readFileSync(ru[0])) !== state.ruHash))
      throw new Error(`${entry.batch}: RU differs from private state`);
    if (state && en.length && (!state.enHash || hash(readFileSync(en[0])) !== state.enHash))
      throw new Error(`${entry.batch}: EN differs from private state`);
    const complete = entry.kind === 'text' ? ru.length && en.length : ru.length;
    if (complete) return { entry, prompts, fingerprint, path, state, action: 'skip' as const };
    if (!state && (ru.length || en.length))
      return { entry, prompts, fingerprint, path, state, action: 'blocked-existing' as const };
    if (
      state &&
      (state.phase === 'ru-pending' || state.phase === 'en-pending' || state.phase === 'done')
    )
      return { entry, prompts, fingerprint, path, state, action: 'blocked-state' as const };
    return { entry, prompts, fingerprint, path, state, action: 'generate' as const };
  });
  const actionable = jobs.filter((job) => job.action !== 'skip');
  const selected = options.limit ? actionable.slice(0, options.limit) : actionable;
  for (const job of jobs.filter((j) => j.action === 'skip'))
    log(`${job.entry.batch}: skip (already exists)`);
  const requests = selected.reduce(
    (sum, job) =>
      sum +
      (job.action !== 'generate'
        ? 0
        : job.state?.phase === 'en-ready'
          ? 0
          : job.state?.phase === 'ru-ready'
            ? job.entry.kind === 'text'
              ? 1
              : 0
            : job.entry.kind === 'text'
              ? 2
              : 1),
    0
  );
  for (const job of selected)
    log(`${job.entry.batch}: ${job.action}${job.state ? ` (${job.state.phase})` : ''}`);
  log(
    `Planned output images: ${requests}; image-output estimate $${(requests * 0.0336).toFixed(4)} (excludes input, text/thinking and retries; not a spending cap)`
  );
  if (!options.execute) return;
  if (selected.some((j) => j.action.startsWith('blocked')))
    throw new Error('Blocked batch: inspect existing files/private state; no requests sent');
  if (!selected.length) return;
  if (!generator) throw new Error('Generator required for --execute');
  // The hash of a saved JPEG says nothing about the model answer it was made from. Check all
  // saved answers before the first call or write, so a bad batch later in the list costs nothing.
  const work: { job: (typeof selected)[number]; saved?: State }[] = [];
  for (const job of selected)
    work.push({ job, saved: job.state && (await checkedState(job.state, job.entry.kind)) });
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  const privateDir = join(options.dir, '.emoji-generate-private');
  mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  if (!lstatSync(privateDir).isDirectory())
    throw new Error('Private state path must be a real directory');
  chmodSync(privateDir, 0o700);
  const lock = join(privateDir, 'lock');
  mkdirSync(lock, { mode: 0o700 });
  try {
    for (const { job, saved } of work) {
      // Re-read under lock, and fail closed if the state on disk is not the one checked above.
      if (
        existsSync(job.path) !== !!job.state ||
        (job.state &&
          JSON.stringify(JSON.parse(readFileSync(job.path, 'utf8'))) !== JSON.stringify(job.state))
      )
        throw new Error(`${job.entry.batch}: state changed since planning`);
      let state = saved;
      if (!state) {
        if (
          existing(options.dir, job.entry.batch).length ||
          existing(options.dir, `${job.entry.batch}-en`).length
        )
          throw new Error(`${job.entry.batch}: image appeared since planning`);
        // Login is safe to retry. Only mark the request pending once it can be sent.
        const send = typeof generator === 'function' ? generator : await generator.prepare();
        state = {
          version: 1,
          id: job.entry.batch,
          fingerprint: job.fingerprint,
          phase: 'ru-pending',
        };
        saveState(job.path, state);
        const contents: Content[] = [
          {
            role: 'user',
            parts: [
              { text: job.prompts[0] },
              ...refs.map((data) => ({
                inlineData: { mimeType: 'image/webp', data: data.toString('base64') },
              })),
            ],
          },
        ];
        const { model, png } = await generateBatchImage(send, contents);
        const ru = await jpeg(png);
        state = {
          ...state,
          phase: 'ru-ready',
          contents: [...contents, model],
          ru: ru.toString('base64'),
          ruHash: hash(ru),
        };
        saveState(job.path, state);
      }
      const ruBytes = state.ru && Buffer.from(state.ru, 'base64');
      if (!ruBytes || !state.ruHash || hash(ruBytes) !== state.ruHash)
        throw new Error('Invalid RU state');
      await output(options.dir, job.entry.batch, ruBytes, state.ruHash);
      if (job.entry.kind === 'text') {
        if (state.phase === 'ru-ready') {
          if (existing(options.dir, `${job.entry.batch}-en`).length)
            throw new Error('EN appeared since planning');
          if (!state.contents || state.contents.length !== 2)
            throw new Error('Missing conversation history');
          const contents: Content[] = [
            ...state.contents,
            { role: 'user', parts: [{ text: job.prompts[1] }] },
          ];
          const send = typeof generator === 'function' ? generator : await generator.prepare();
          state = { ...state, phase: 'en-pending' };
          saveState(job.path, state);
          const { model, png } = await generateBatchImage(send, contents);
          const en = await jpeg(png);
          state = {
            ...state,
            phase: 'en-ready',
            contents: [...contents, model],
            en: en.toString('base64'),
            enHash: hash(en),
          };
          saveState(job.path, state);
        }
        if (!state.en || !state.enHash || hash(Buffer.from(state.en, 'base64')) !== state.enHash)
          throw new Error('Invalid EN state');
        await output(
          options.dir,
          `${job.entry.batch}-en`,
          Buffer.from(state.en, 'base64'),
          state.enHash
        );
      }
      state = { ...state, phase: 'done' };
      saveState(job.path, state);
      log(`${job.entry.batch}: saved`);
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

async function cli() {
  const { takeGoogleBatchKey, readGoogleBatchAccess } =
    await import('../src/lib/services/google-ai-access');
  const inheritedKey = takeGoogleBatchKey();
  const options = parseArgs(process.argv.slice(2));
  let generator: BatchGenerator | undefined;
  if (options.execute) {
    const access = await readGoogleBatchAccess(
      process.env.EMOJI_GEMINI_KEYCHAIN === '1'
        ? async () => (await import('./lib/gemini-keychain')).readGeminiKeychain()
        : undefined,
      inheritedKey
    );
    if (!access) throw new Error('Google AI access is required for --execute');
    const { createGoogleImageGenerator } = await import('../src/lib/services/emoji-image-adapters');
    generator = createGoogleImageGenerator(access);
  }
  await run(options, generator);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  cli().catch((error) => {
    // SDK errors may contain transformed secrets, request headers or URLs; do not print them.
    console.error(
      process.argv.includes('--execute')
        ? 'Generation failed; inspect private state before retrying'
        : String(error?.message ?? 'Unknown error')
    );
    process.exitCode = 1;
  });
