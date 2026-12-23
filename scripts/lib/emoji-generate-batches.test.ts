// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import type { GenerateContentResponse } from '@google/genai';
import { onePixelPng, REFUSED_PNG } from '@/test/emoji-image-fixtures';
import { parseArgs, parsePrompts, run, type Generator } from '../emoji-generate-batches';

const faults = vi.hoisted(() => ({
  write: undefined as undefined | ((fd: number, data: Buffer) => void),
  link: undefined as undefined | ((source: string, target: string) => void),
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (typeof args[0] === 'number' && faults.write)
        return faults.write(args[0], args[1] as Buffer);
      return fs.writeFileSync(...args);
    },
    linkSync: (source: string, target: string) => {
      faults.link?.(source, target);
      return fs.linkSync(source, target);
    },
  };
});

const batches = join(process.cwd(), 'docs/emoji-batches');
const scratch = process.env.TMPDIR || '/tmp';
let dir: string;
let image: string;

beforeEach(async () => {
  dir = mkdtempSync(join(scratch, 'emoji-generator-test-'));
  image = (
    await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer()
  ).toString('base64');
});

afterEach(() => {
  faults.write = undefined;
  faults.link = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function fakeGenerator(mimeType = 'image/png') {
  return vi.fn<Generator>(
    async () =>
      ({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ text: 'Generated image' }, { inlineData: { mimeType, data: image } }],
            },
          },
        ],
      }) as GenerateContentResponse
  );
}

function prompts(id: string, kind: 'universal' | 'text') {
  return parsePrompts(readFileSync(join(batches, 'batches', `${id}.md`), 'utf8'), kind);
}

describe('emoji batch generator', () => {
  it.each(REFUSED_PNG)(
    'does not publish RU or request EN after a PNG with %s',
    async (_, bytes) => {
      image = bytes.toString('base64');
      const generator = fakeGenerator();
      const options = { execute: true, dir, only: ['text-001'] };
      await expect(run(options, generator, () => {})).rejects.toMatchObject({
        kind: 'invalid-png',
      });
      expect(generator).toHaveBeenCalledTimes(1);
      expect(existsSync(join(dir, 'text-001.jpg'))).toBe(false);
      expect(existsSync(join(dir, 'text-001-en.jpg'))).toBe(false);
      const state = JSON.parse(
        readFileSync(join(dir, '.emoji-generate-private/text-001.json'), 'utf8')
      );
      expect(state.phase).toBe('ru-pending');
      expect(state).not.toHaveProperty('contents');
    }
  );

  it.each(['jpeg', 'webp'] as const)(
    'accepts mislabeled %s and still publishes JPEG',
    async (format) => {
      image = (await sharp(Buffer.from(image, 'base64')).toFormat(format).toBuffer()).toString(
        'base64'
      );
      const generator = fakeGenerator('application/octet-stream');
      await run({ execute: true, dir, only: ['batch-001'] }, generator, () => {});
      expect(generator).toHaveBeenCalledTimes(1);
      expect((await sharp(join(dir, 'batch-001.jpg')).metadata()).format).toBe('jpeg');
    }
  );

  it('rejects even a decodable GIF reported as PNG before publishing', async () => {
    image = (await sharp(Buffer.from(image, 'base64')).gif().toBuffer()).toString('base64');
    const generator = fakeGenerator();
    await expect(
      run({ execute: true, dir, only: ['batch-001'] }, generator, () => {})
    ).rejects.toMatchObject({ kind: 'unsupported-format' });
    expect(generator).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, 'batch-001.jpg'))).toBe(false);
  });

  it('defaults to dry-run and reports a plan without creating files or calling the generator', async () => {
    const target = join(dir, 'not-created');
    const generator = fakeGenerator();
    const logs: string[] = [];
    expect(parseArgs(['--dir', target, '--only', 'text-001'])).toMatchObject({ execute: false });
    await run({ execute: false, dir: target, only: ['text-001'] }, generator, (s) => logs.push(s));
    expect(generator).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
    expect(logs.join('\n')).toMatch(/text-001: generate/);
    expect(logs.join('\n')).toMatch(/Planned output images: 2/);
  });

  it('skips existing batches and applies the limit to missing batches', async () => {
    const original = Buffer.from('existing image must not be overwritten');
    writeFileSync(join(dir, 'batch-001.png'), original);
    const generator = fakeGenerator();
    await run(
      { execute: true, dir, only: ['batch-001', 'batch-002', 'batch-003'], limit: 1 },
      generator,
      () => {}
    );
    expect(generator).toHaveBeenCalledTimes(1);
    const contents = generator.mock.calls[0][0].contents as Array<{
      role: string;
      parts: unknown[];
    }>;
    expect(contents[0].role).toBe('user');
    expect(contents[0].parts[0]).toEqual({ text: prompts('batch-002', 'universal')[0] });
    expect(readFileSync(join(dir, 'batch-001.png'))).toEqual(original);
    expect(existsSync(join(dir, 'batch-002.jpg'))).toBe(true);
    expect(existsSync(join(dir, 'batch-003.jpg'))).toBe(false);
  });

  it('generates RU then EN in the same conversation and is idempotent', async () => {
    const generator = fakeGenerator();
    const options = { execute: true, dir, only: ['text-001'] };
    await run(options, generator, () => {});
    expect(generator).toHaveBeenCalledTimes(2);
    const [ru, en] = generator.mock.calls.map(([request]) => request);
    expect(ru.model).toBe('gemini-nano-banana-2.1');
    expect(en.model).toBe(ru.model);
    for (const request of [ru, en]) {
      expect(request.config).toMatchObject({
        responseModalities: ['TEXT', 'IMAGE'],
        httpOptions: {
          extraBody: {
            generationConfig: {
              responseFormat: {
                image: {
                  mimeType: 'IMAGE_PNG',
                  aspectRatio: 'ASPECT_RATIO_ONE_BY_ONE',
                  imageSize: 'IMAGE_SIZE_ONE_K',
                },
              },
            },
          },
        },
      });
    }
    const ruHistory = ru.contents as Array<{ role: string; parts: unknown[] }>;
    const enHistory = en.contents as Array<{ role: string; parts: unknown[] }>;
    expect(ruHistory).toHaveLength(1);
    expect(ruHistory[0].role).toBe('user');
    expect(ruHistory[0].parts).toHaveLength(5);
    expect(ruHistory[0].parts[0]).toEqual({ text: prompts('text-001', 'text')[0] });
    expect(enHistory).toEqual([
      ruHistory[0],
      {
        role: 'model',
        parts: [
          { text: 'Generated image' },
          { inlineData: { mimeType: 'image/png', data: image } },
        ],
      },
      { role: 'user', parts: [{ text: prompts('text-001', 'text')[1] }] },
    ]);
    const ruFile = readFileSync(join(dir, 'text-001.jpg'));
    const enFile = readFileSync(join(dir, 'text-001-en.jpg'));
    expect((await sharp(ruFile).metadata()).format).toBe('jpeg');
    expect((await sharp(enFile).metadata()).format).toBe('jpeg');
    await run(options, generator, () => {});
    expect(generator).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(dir, 'text-001.jpg'))).toEqual(ruFile);
    expect(readFileSync(join(dir, 'text-001-en.jpg'))).toEqual(enFile);
  });

  it('refuses a partial pre-existing text batch before making any requests', async () => {
    const original = Buffer.from('manual RU');
    writeFileSync(join(dir, 'text-001.png'), original);
    const generator = fakeGenerator();
    await expect(
      run({ execute: true, dir, only: ['batch-001', 'text-001'] }, generator, () => {})
    ).rejects.toThrow(/blocked/i);
    expect(generator).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, 'text-001.png'))).toEqual(original);
    expect(existsSync(join(dir, 'batch-001.jpg'))).toBe(false);
    expect(existsSync(join(dir, 'text-001-en.jpg'))).toBe(false);
  });

  it('does not retry an uncertain pending request after generator failure', async () => {
    const generator = vi.fn<Generator>(async () => {
      throw new Error('connection lost');
    });
    const options = { execute: true, dir, only: ['text-001'] };
    await expect(run(options, generator, () => {})).rejects.toThrow('connection lost');
    const statePath = join(dir, '.emoji-generate-private', 'text-001.json');
    expect(JSON.parse(readFileSync(statePath, 'utf8')).phase).toBe('ru-pending');
    await expect(run(options, generator, () => {})).rejects.toThrow(/blocked/i);
    expect(generator).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, 'text-001.jpg'))).toBe(false);
  });

  type Phase = 'ru-pending' | 'ru-ready' | 'en-pending' | 'en-ready' | 'done';
  type Saved = { id: string; phase: Phase; answers: { bytes: Buffer; mimeType?: string }[] };
  const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const statePath = (id: string) => join(dir, '.emoji-generate-private', `${id}.json`);
  const goodPng = onePixelPng(2, [255, 0, 0]);

  // Writes the state that master (f639f2e) leaves after an interrupted run: the provider's own
  // image bytes, label and signature in the history, next to the JPEG prepared from them.
  async function saveInterrupted({ id, phase, answers }: Saved) {
    faults.link = () => {
      throw new Error('interrupted');
    };
    await expect(
      run({ execute: true, dir, only: [id] }, fakeGenerator(), () => {})
    ).rejects.toThrow('interrupted');
    faults.link = undefined;
    const { fingerprint, contents } = JSON.parse(readFileSync(statePath(id), 'utf8'));
    const text = id.startsWith('text');
    const [ru, en] = await Promise.all(
      ['#ff0000', '#0000ff'].map((background) =>
        sharp({ create: { width: 2, height: 2, channels: 3, background } })
          .jpeg()
          .toBuffer()
      )
    );
    const turns = answers.map(({ bytes, mimeType = 'image/png' }, i) => [
      i ? { role: 'user', parts: [{ text: prompts(id, 'text')[1] }] } : contents[0],
      {
        role: 'model',
        parts: [
          { text: 'Generated image' },
          {
            inlineData: { mimeType, data: bytes.toString('base64') },
            thoughtSignature: `signature-${i}`,
          },
        ],
      },
    ]);
    const state = {
      version: 1,
      id,
      fingerprint,
      phase,
      contents: turns.flat(),
      ru: ru.toString('base64'),
      ruHash: sha256(ru),
      ...(answers.length > 1 ? { en: en.toString('base64'), enHash: sha256(en) } : {}),
    };
    writeFileSync(statePath(id), JSON.stringify(state));
    if (text) writeFileSync(join(dir, `${id}.jpg`), ru);
    return { state, ru, en };
  }

  function snapshot() {
    return Object.fromEntries(
      readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path, entry.isFile() ? readFileSync(path, 'base64') : 'directory'];
      })
    );
  }

  async function expectRefusedUntouched(only: string[], error: object | RegExp) {
    const before = snapshot();
    const generator = fakeGenerator();
    const result = expect(run({ execute: true, dir, only }, generator, () => {})).rejects;
    await (error instanceof RegExp ? result.toThrow(error) : result.toMatchObject(error));
    expect(generator).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  }

  const invalidPng = { kind: 'invalid-png' };
  const good = { bytes: goodPng };

  describe.each(REFUSED_PNG)('resume with a saved PNG with %s', (_, bytes) => {
    const bad = { bytes };
    it.each<[string, Saved]>([
      ['universal ru-ready', { id: 'batch-001', phase: 'ru-ready', answers: [bad] }],
      ['text ru-ready', { id: 'text-001', phase: 'ru-ready', answers: [bad] }],
      ['text en-ready, EN refused', { id: 'text-001', phase: 'en-ready', answers: [good, bad] }],
      ['text en-ready, RU refused', { id: 'text-001', phase: 'en-ready', answers: [bad, good] }],
    ])('refuses %s without a call or a write', async (_name, saved) => {
      await saveInterrupted(saved);
      await expectRefusedUntouched([saved.id], invalidPng);
    });
  });

  // Every kind and phase, resumable or not, holding only refused answers.
  it.each<[string, Phase, object | RegExp]>([
    ['batch-001', 'ru-pending', /blocked/i],
    ['batch-001', 'ru-ready', invalidPng],
    ['batch-001', 'en-pending', /blocked/i],
    ['batch-001', 'en-ready', /conversation history/],
    ['batch-001', 'done', /blocked/i],
    ['batch-001', 'unknown' as Phase, /conversation history/],
    ['text-001', 'ru-pending', /blocked/i],
    ['text-001', 'ru-ready', invalidPng],
    ['text-001', 'en-pending', /blocked/i],
    ['text-001', 'en-ready', invalidPng],
    ['text-001', 'done', /blocked/i],
    ['text-001', 'unknown' as Phase, /conversation history/],
  ])('no branch goes around the saved answer check: %s in %s', async (id, phase, error) => {
    const bad = { bytes: onePixelPng(3, [1], [['PLTE', [255, 0, 0]]]) };
    const answers = id === 'text-001' && phase === 'en-ready' ? [bad, bad] : [bad];
    await saveInterrupted({ id, phase, answers });
    await expectRefusedUntouched([id], error);
  });

  describe.each<[string, Saved]>([
    ['universal ru-ready', { id: 'batch-001', phase: 'ru-ready', answers: [good] }],
    ['text ru-ready', { id: 'text-001', phase: 'ru-ready', answers: [good] }],
    ['text en-ready', { id: 'text-001', phase: 'en-ready', answers: [good, good] }],
  ])('resume of a saved %s', (_, saved) => {
    it.each(['missing', 'short', 'long', 'reordered'])('refuses a %s history', async (shape) => {
      const { state } = await saveInterrupted(saved);
      const { contents, ...rest } = state;
      const broken = {
        missing: undefined,
        short: contents.slice(0, -1),
        long: [...contents, contents[0]],
        reordered: [...contents].reverse(),
      }[shape];
      writeFileSync(statePath(saved.id), JSON.stringify({ ...rest, contents: broken }));
      await expectRefusedUntouched([saved.id], /conversation history/);
    });

    it.each(['RGB', 'RGBA', 'jpeg', 'webp'] as const)(
      'publishes from %s answers without regenerating them',
      async (format) => {
        const bytes =
          format === 'RGB'
            ? goodPng
            : format === 'RGBA'
              ? onePixelPng(6, [255, 0, 0, 128])
              : await sharp(goodPng).toFormat(format).toBuffer();
        const mimeType = format.startsWith('RGB') ? 'image/png' : `image/${format}`;
        const answers = saved.answers.map(() => ({ bytes, mimeType }));
        const { state, ru, en } = await saveInterrupted({ ...saved, answers });
        const { id } = saved;
        const callsEn = id === 'text-001' && saved.phase === 'ru-ready';
        const generator = fakeGenerator();
        const options = { execute: true, dir, only: [id] };
        await run(options, generator, () => {});
        expect(generator).toHaveBeenCalledTimes(callsEn ? 1 : 0);
        if (callsEn) {
          // Original bytes and thought signatures, then the EN prompt.
          expect(generator.mock.calls[0][0].contents).toEqual([
            ...state.contents,
            { role: 'user', parts: [{ text: prompts(id, 'text')[1] }] },
          ]);
        }
        expect(readFileSync(join(dir, `${id}.jpg`))).toEqual(ru);
        if (saved.phase === 'en-ready') expect(readFileSync(join(dir, `${id}-en.jpg`))).toEqual(en);
        expect(existsSync(join(dir, `${id}-en.jpg`))).toBe(id === 'text-001');
        const done = JSON.parse(readFileSync(statePath(id), 'utf8'));
        expect(done.phase).toBe('done');
        expect(done.contents.slice(0, state.contents.length)).toEqual(state.contents);
        await run(options, generator, () => {});
        expect(generator).toHaveBeenCalledTimes(callsEn ? 1 : 0);
      }
    );
  });

  it.each<[string, Saved]>([
    ['universal ru-ready', { id: 'batch-002', phase: 'ru-ready', answers: [] }],
    ['text ru-ready', { id: 'text-001', phase: 'ru-ready', answers: [] }],
    ['text en-ready', { id: 'text-001', phase: 'en-ready', answers: [good] }],
  ])('a refused %s later in the list costs the first batch nothing', async (_, saved) => {
    const bad = { bytes: REFUSED_PNG[0][1] };
    await saveInterrupted({ ...saved, answers: [...saved.answers, bad] });
    await expectRefusedUntouched(['batch-001', saved.id], invalidPng);
  });

  it('refuses a state replaced after its answers were checked', async () => {
    const { state } = await saveInterrupted({
      id: 'batch-002',
      phase: 'ru-ready',
      answers: [good],
    });
    const respond = fakeGenerator();
    const generator = vi.fn<Generator>(async (request) => {
      state.contents[1].parts[1].inlineData.data = REFUSED_PNG[0][1].toString('base64');
      writeFileSync(statePath('batch-002'), JSON.stringify(state));
      return respond(request);
    });
    await expect(
      run({ execute: true, dir, only: ['batch-001', 'batch-002'] }, generator, () => {})
    ).rejects.toThrow(/state changed/);
    expect(generator).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, 'batch-002.jpg'))).toBe(false);
  });

  it('rejects a generated image that has been modified rather than overwriting it', async () => {
    const generator = fakeGenerator();
    const options = { execute: true, dir, only: ['text-001'] };
    await run(options, generator, () => {});
    const changed = Buffer.from('modified by user');
    writeFileSync(join(dir, 'text-001.jpg'), changed);
    generator.mockClear();
    await expect(run(options, generator, () => {})).rejects.toThrow(/differs|refus/i);
    expect(generator).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, 'text-001.jpg'))).toEqual(changed);
  });

  it('recovers a failed partial JPEG write from ready state without another request', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const generator = fakeGenerator();
    const options = { execute: true, dir, only: ['batch-001'] };
    faults.write = (fd, data) => {
      fs.writeFileSync(fd, data.subarray(0, 10));
      throw new Error('disk full');
    };
    await expect(run(options, generator, () => {})).rejects.toThrow('disk full');
    expect(existsSync(join(dir, 'batch-001.jpg'))).toBe(false);
    expect(
      readdirSync(dir).filter(
        (name) => name.startsWith('.emoji-generate-') && name.endsWith('.tmp')
      )
    ).toEqual([]);
    const state = JSON.parse(
      readFileSync(join(dir, '.emoji-generate-private', 'batch-001.json'), 'utf8')
    );
    expect(state.phase).toBe('ru-ready');
    faults.write = undefined;
    await run(options, generator, () => {});
    expect(generator).toHaveBeenCalledTimes(1);
    expect((await sharp(join(dir, 'batch-001.jpg')).metadata()).format).toBe('jpeg');
    expect(readFileSync(join(dir, 'batch-001.jpg'))).toEqual(Buffer.from(state.ru, 'base64'));
  });

  it('rejects a silent short write and estimates universal recovery as zero calls', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const generator = fakeGenerator();
    const options = { execute: true, dir, only: ['batch-001'] };
    faults.write = (fd, data) => {
      fs.writeFileSync(fd, data.subarray(0, 10));
    };
    await expect(run(options, generator, () => {})).rejects.toThrow('incomplete image write');
    expect(existsSync(join(dir, 'batch-001.jpg'))).toBe(false);
    faults.write = undefined;
    const logs: string[] = [];
    await run({ ...options, execute: false }, undefined, (line) => logs.push(line));
    expect(logs.join('\n')).toContain('Planned output images: 0;');
    await run(options, generator, () => {});
    expect(generator).toHaveBeenCalledTimes(1);
  });

  it('estimates text ru-ready recovery as one call', async () => {
    const generator = fakeGenerator();
    const options = { execute: true, dir, only: ['text-001'] };
    faults.link = () => {
      throw new Error('publication failed');
    };
    await expect(run(options, generator, () => {})).rejects.toThrow('publication failed');
    faults.link = undefined;
    const logs: string[] = [];
    await run({ ...options, execute: false }, undefined, (line) => logs.push(line));
    expect(logs.join('\n')).toContain('Planned output images: 1;');
  });

  it('publishes complete bytes atomically and does not overwrite a racing destination', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const generator = fakeGenerator();
    const options = { execute: true, dir, only: ['batch-001'] };
    const competing = Buffer.from('concurrent image');
    faults.link = (source, target) => {
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(source).subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
      expect(fs.statSync(source).mode & 0o777).toBe(0o600);
      fs.writeFileSync(target, competing, { flag: 'wx' });
    };
    await expect(run(options, generator, () => {})).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(join(dir, 'batch-001.jpg'))).toEqual(competing);
    expect(
      readdirSync(dir).filter(
        (name) => name.startsWith('.emoji-generate-') && name.endsWith('.tmp')
      )
    ).toEqual([]);
    faults.link = undefined;
    await expect(run(options, generator, () => {})).rejects.toThrow(/differs|refus/i);
    expect(generator).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(dir, 'batch-001.jpg'))).toEqual(competing);
  });

  it('recovers a failed EN publication without repeating either generation', async () => {
    const generator = fakeGenerator();
    const options = { execute: true, dir, only: ['text-001'] };
    faults.link = (_source, target) => {
      if (target.endsWith('text-001-en.jpg')) throw new Error('link failed');
    };
    await expect(run(options, generator, () => {})).rejects.toThrow('link failed');
    const ru = readFileSync(join(dir, 'text-001.jpg'));
    expect(existsSync(join(dir, 'text-001-en.jpg'))).toBe(false);
    const state = JSON.parse(
      readFileSync(join(dir, '.emoji-generate-private', 'text-001.json'), 'utf8')
    );
    expect(state.phase).toBe('en-ready');
    faults.link = undefined;
    await run(options, generator, () => {});
    expect(generator).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(dir, 'text-001.jpg'))).toEqual(ru);
    expect(readFileSync(join(dir, 'text-001-en.jpg'))).toEqual(Buffer.from(state.en, 'base64'));
    expect(
      readdirSync(dir).filter(
        (name) => name.startsWith('.emoji-generate-') && name.endsWith('.tmp')
      )
    ).toEqual([]);
  });
});
