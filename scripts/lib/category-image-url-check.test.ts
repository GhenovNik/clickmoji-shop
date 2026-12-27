import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import {
  checkCategoryImageUrls,
  extractSeedCategories,
  formatCategoryImageReportLines,
  parseCheckCategoryImagesArgs,
} from './category-image-url-check';

async function tinyWebpBytes(): Promise<Buffer> {
  return sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 200, g: 100, b: 50, alpha: 1 } },
  })
    .webp()
    .toBuffer();
}

describe('category-image-url-check', () => {
  it('extracts category rows from prisma/seed.ts without reading product rows', () => {
    const seedSource = readFileSync(resolve('prisma/seed.ts'), 'utf8');
    const categories = extractSeedCategories(seedSource);

    expect(categories.length).toBeGreaterThanOrEqual(18);
    expect(categories[0]).toMatchObject({ name: 'Овощи', nameEn: 'Vegetables', imageUrl: null });
    expect(categories.every((c) => c.imageUrl === null)).toBe(true);
  });

  it('extracts explicit category imageUrl entries while ignoring comments and nested products', () => {
    const sample = `
      const categories = [
        {
          name: 'Drinks',
          nameEn: 'Beverages',
          imageUrl: 'https://utfs.io/f/drinks.webp',
          products: [
            { name: 'Cola', imageUrl: 'https://utfs.io/f/cola.webp' },
          ],
        },
        {
          // imageUrl: 'https://utfs.io/f/commented-out.webp',
          name: 'Fruit',
          nameEn: 'Fruits',
        },
      ];
    `;
    expect(extractSeedCategories(sample)).toEqual([
      { name: 'Drinks', nameEn: 'Beverages', imageUrl: 'https://utfs.io/f/drinks.webp' },
      { name: 'Fruit', nameEn: 'Fruits', imageUrl: null },
    ]);
  });

  it('fails on non-200, non-image, missing custom URL, and disallowed host', async () => {
    const good = 'https://3kv5vvupx6.ufs.sh/f/good.webp';
    const missing = 'https://3kv5vvupx6.ufs.sh/f/missing.webp';
    const html = 'https://3kv5vvupx6.ufs.sh/f/html.webp';
    const webp = await tinyWebpBytes();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://clickmoji-shop.vercel.app/api/categories') {
        return Response.json([
          {
            name: 'Овощи',
            nameEn: 'Vegetables',
            isCustom: false,
            imageUrl: null,
          },
          {
            name: 'Good',
            nameEn: 'Good',
            isCustom: true,
            imageUrl: good,
          },
          {
            name: 'Напитки',
            nameEn: 'Beverages',
            isCustom: true,
            imageUrl: missing,
          },
          {
            name: 'Html200',
            nameEn: 'Html200',
            isCustom: true,
            imageUrl: html,
          },
          {
            name: 'WrongHost',
            nameEn: 'WrongHost',
            isCustom: true,
            imageUrl: 'https://evil.example/f/pic.webp',
          },
          {
            name: 'EmptyCustom',
            nameEn: 'EmptyCustom',
            isCustom: true,
            imageUrl: null,
          },
        ]);
      }
      if (url === missing) {
        return new Response('<html>404</html>', {
          status: 404,
          headers: { 'content-type': 'text/html;charset=UTF-8' },
        });
      }
      if (url === html) {
        return new Response('<html>not an image</html>', {
          status: 200,
          headers: { 'content-type': 'text/html;charset=UTF-8' },
        });
      }
      if (url === good || url === 'https://evil.example/f/pic.webp') {
        return new Response(init?.method === 'HEAD' ? null : new Uint8Array(webp), {
          status: 200,
          headers: { 'content-type': 'image/webp' },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const report = await checkCategoryImageUrls({
      seedSource: `const categories = [{ name: 'SeedOk', nameEn: 'SeedOk', imageUrl: '${good}' }];`,
      apiUrl: 'https://clickmoji-shop.vercel.app/api/categories',
      fetchImpl: fetchMock as typeof fetch,
    });

    expect(report.exitCode).toBe(1);
    expect(report.okCount).toBe(2);
    expect(report.failedCount).toBe(4);
    expect(report.emojiOnlyCount).toBe(1);

    const byName = new Map(report.entries.map((entry) => [entry.name, entry]));
    expect(byName.get('SeedOk')?.ok).toBe(true);
    expect(byName.get('Good')?.ok).toBe(true);
    expect(byName.get('Напитки')).toMatchObject({
      ok: false,
      allowedByConfig: true,
      status: 'HTTP 404',
    });
    expect(byName.get('Html200')).toMatchObject({
      ok: false,
      allowedByConfig: true,
      status: 'NOT_AN_IMAGE',
    });
    expect(byName.get('WrongHost')).toMatchObject({
      ok: false,
      allowedByConfig: false,
      status: 'DISALLOWED_HOST',
    });
    expect(byName.get('EmptyCustom')).toMatchObject({
      ok: false,
      allowedByConfig: null,
      status: 'MISSING_URL',
    });

    const output = formatCategoryImageReportLines(report).join('\n');
    expect(output).toContain('Напитки (Beverages)');
    expect(output).toContain('HTTP 404');
    expect(output).toContain('Summary: checked=6, ok=2, failed=4, emoji_only=1');
  });

  it('rejects API errors instead of reporting silent success', async () => {
    const fetchMock = vi.fn(async () => new Response('boom', { status: 503 }));
    await expect(
      checkCategoryImageUrls({
        seedSource: 'const categories = [];',
        apiUrl: 'https://clickmoji-shop.vercel.app/api/categories',
        fetchImpl: fetchMock as typeof fetch,
      })
    ).rejects.toThrow(/HTTP 503/);
  });

  it('parses CLI flags cleanly and rejects invalid combinations', () => {
    expect(parseCheckCategoryImagesArgs([], 'https://example.com/api/categories')).toEqual({
      help: false,
      offline: false,
      apiUrl: 'https://example.com/api/categories',
    });
    expect(
      parseCheckCategoryImagesArgs(['--offline'], 'https://example.com/api/categories')
    ).toEqual({
      help: false,
      offline: true,
      apiUrl: null,
    });
    expect(() =>
      parseCheckCategoryImagesArgs(
        ['--offline', '--api-url', 'https://other.test/api/categories'],
        'https://example.com/api/categories'
      )
    ).toThrow(/Cannot combine/);
    expect(() =>
      parseCheckCategoryImagesArgs(['--api-url'], 'https://example.com/api/categories')
    ).toThrow(/requires a value/);
  });
});
