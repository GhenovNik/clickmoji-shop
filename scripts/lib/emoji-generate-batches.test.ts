// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import type { GenerateContentResponse } from '@google/genai';
import { REFUSED_PNG } from '@/test/emoji-image-fixtures';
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

  async function savedRu(format: 'jpeg' | 'webp' | 'png') {
    image = (await sharp(Buffer.from(image, 'base64')).toFormat(format).toBuffer()).toString(
      'base64'
    );
    const generator = fakeGenerator(`image/${format}`);
    const options = { execute: true, dir, only: ['text-001'] };
    await run(options, generator, () => {});
    const statePath = join(dir, '.emoji-generate-private', 'text-001.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.phase = 'ru-ready';
    state.contents = state.contents.slice(0, 2);
    state.contents[1].parts[1].thoughtSignature = 'preserve-signature';
    delete state.en;
    delete state.enHash;
    writeFileSync(statePath, JSON.stringify(state));
    rmSync(join(dir, 'text-001-en.jpg'));
    const ruFile = readFileSync(join(dir, 'text-001.jpg'));
    generator.mockClear();
    return { generator, options, state, statePath, ruFile };
  }

  it.each(REFUSED_PNG)('stops before EN when the saved RU is a PNG with %s', async (_, bytes) => {
    const { generator, options, state, statePath, ruFile } = await savedRu('png');
    state.contents[1].parts[1].inlineData.data = bytes.toString('base64');
    const original = JSON.stringify(state);
    writeFileSync(statePath, original);
    await expect(run(options, generator, () => {})).rejects.toMatchObject({ kind: 'invalid-png' });
    expect(generator).not.toHaveBeenCalled();
    expect(readFileSync(statePath, 'utf8')).toBe(original);
    expect(readFileSync(join(dir, 'text-001.jpg'))).toEqual(ruFile);
    expect(existsSync(join(dir, 'text-001-en.jpg'))).toBe(false);
  });

  it.each(['png', 'jpeg', 'webp'] as const)(
    'resumes a valid %s RU turn without regenerating RU',
    async (format) => {
      const { generator, options, state, ruFile } = await savedRu(format);
      await run(options, generator, () => {});
      expect(generator).toHaveBeenCalledTimes(1);
      const request = generator.mock.calls[0][0];
      expect(request.contents).toEqual([
        ...state.contents,
        { role: 'user', parts: [{ text: prompts('text-001', 'text')[1] }] },
      ]);
      expect(readFileSync(join(dir, 'text-001.jpg'))).toEqual(ruFile);
      expect(existsSync(join(dir, 'text-001-en.jpg'))).toBe(true);
    }
  );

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
