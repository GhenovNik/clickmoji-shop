// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import type { GenerateContentResponse } from '@google/genai';
import { parseArgs, parsePrompts, run, type Generator } from '../emoji-generate-batches';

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

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fakeGenerator() {
  return vi.fn<Generator>(
    async () =>
      ({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: 'Generated image' },
                { inlineData: { mimeType: 'image/png', data: image } },
              ],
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

  it('resumes an RU-ready text batch using the saved history without regenerating RU', async () => {
    const generator = fakeGenerator();
    const options = { execute: true, dir, only: ['text-001'] };
    await run(options, generator, () => {});
    const statePath = join(dir, '.emoji-generate-private', 'text-001.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.phase = 'ru-ready';
    state.contents = state.contents.slice(0, 2);
    delete state.en;
    delete state.enHash;
    writeFileSync(statePath, JSON.stringify(state));
    rmSync(join(dir, 'text-001-en.jpg'));
    const ruFile = readFileSync(join(dir, 'text-001.jpg'));
    generator.mockClear();
    await run(options, generator, () => {});
    expect(generator).toHaveBeenCalledTimes(1);
    const request = generator.mock.calls[0][0];
    expect(request.contents).toEqual([
      ...state.contents,
      { role: 'user', parts: [{ text: prompts('text-001', 'text')[1] }] },
    ]);
    expect(readFileSync(join(dir, 'text-001.jpg'))).toEqual(ruFile);
    expect(existsSync(join(dir, 'text-001-en.jpg'))).toBe(true);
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
});
