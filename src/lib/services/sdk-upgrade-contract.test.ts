// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateWithGoogleImage } from './emoji-image-adapters';
import { TINY_PNG_BYTES } from '@/test/emoji-image-fixtures';

const require = createRequire(import.meta.url);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('upgraded SDK integration contracts', () => {
  it('decodes a successful Google image response using exactly one mocked fetch', async () => {
    vi.stubEnv('GOOGLE_IMAGE_MODEL', undefined);
    vi.stubEnv('IMAGEN_MODEL', undefined);
    const bytes = TINY_PNG_BYTES;
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    { inlineData: { mimeType: 'image/png', data: bytes.toString('base64') } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );
    vi.stubGlobal('fetch', fetch);
    const image = await generateWithGoogleImage({ productName: 'Milk', apiKey: 'synthetic-key' });
    expect(image.imageBuffer).toEqual(bytes);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('dotenv/config loads an explicit synthetic file without overriding existing values', () => {
    const directory = mkdtempSync(join(tmpdir(), 'age962-dotenv-'));
    try {
      const path = join(directory, 'fixture.env');
      writeFileSync(path, 'AGE962_EXISTING=file\nAGE962_LOADED="hello world"\n');
      const output = execFileSync(
        process.execPath,
        [
          '-r',
          require.resolve('dotenv/config'),
          '-e',
          'process.stdout.write(JSON.stringify([process.env.AGE962_EXISTING, process.env.AGE962_LOADED]))',
        ],
        {
          cwd: directory,
          env: { NODE_ENV: 'test', DOTENV_CONFIG_PATH: path, AGE962_EXISTING: 'original' },
          encoding: 'utf8',
        }
      );
      expect(JSON.parse(output)).toEqual(['original', 'hello world']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
