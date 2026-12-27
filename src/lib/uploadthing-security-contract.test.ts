import { readFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { TINY_PNG_BYTES } from '@/test/emoji-image-fixtures';
// Load the SDKs during collection so cold imports don't consume the upload test's timeout.
import { uploadEmojiImage } from './services/emoji-assets';

function read(relativePath: string) {
  return readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(read(relativePath)) as T;
}

type PackageJson = {
  overrides?: Record<string, string>;
  dependencies?: Record<string, string>;
};

type PackageLock = {
  packages: Record<string, { version?: string; overridden?: boolean }>;
};

describe('UploadThing security contract', () => {
  it('keeps UploadThing v7 while overriding vulnerable effect transitives', () => {
    const packageJson = readJson<PackageJson>('package.json');
    const packageLock = readJson<PackageLock>('package-lock.json');

    expect(packageJson.dependencies?.uploadthing).toMatch(/^\^7\./);
    expect(packageJson.dependencies?.['@uploadthing/react']).toMatch(/^\^7\./);
    expect(packageJson.overrides?.effect).toBe('3.22.1');
    expect(packageLock.packages['node_modules/effect']?.version).toBe('3.22.1');
    expect(packageJson.overrides?.['@effect/platform']).toBe('0.97.1');
    expect(packageLock.packages['node_modules/@effect/platform']?.version).toBe('0.97.1');
  });

  it('keeps the UploadThing API surfaces covered by the follow-up issue', () => {
    expect(read('src/app/api/uploadthing/route.ts')).toContain('createRouteHandler');
    expect(read('src/app/api/uploadthing/core.ts')).toContain('createUploadthing');
    expect(read('src/app/api/uploadthing/core.ts')).toContain('productImage');
    expect(read('src/lib/services/emoji-upload.ts')).toContain("from 'uploadthing/server'");
    expect(read('src/lib/services/emoji-upload.ts')).toContain('uploadFiles(file)');
    expect(read('src/lib/uploadthing.ts')).toContain('generateReactHelpers<OurFileRouter>()');
  });

  it('uploads normalized emoji WebP through injectable UTApi-compatible client', async () => {
    const uploadedFiles: File[] = [];

    const result = await uploadEmojiImage({
      imageBuffer: TINY_PNG_BYTES,
      productName: 'Test Milk',
      utapi: {
        uploadFiles: async (file: File) => {
          uploadedFiles.push(file);
          return { data: { ufsUrl: 'https://3kv5vvupx6.ufs.sh/f/test-file.png' } };
        },
      } as never,
    });

    expect(result.imageUrl).toBe('https://3kv5vvupx6.ufs.sh/f/test-file.png');
    expect(result.fileName).toMatch(/^ai-emoji-test-milk-\d+\.webp$/);
    expect(uploadedFiles).toHaveLength(1);
    expect(uploadedFiles[0].type).toBe('image/webp');
    const uploaded = await sharp(Buffer.from(await uploadedFiles[0].arrayBuffer())).metadata();
    expect(uploaded).toMatchObject({ format: 'webp', width: 256, height: 256, hasAlpha: true });
  });
});
