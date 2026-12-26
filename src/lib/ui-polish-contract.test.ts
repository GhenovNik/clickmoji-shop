import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchRemotePattern } from 'next/dist/shared/lib/match-remote-pattern';
import nextConfig from '../../next.config';

function read(relativePath: string) {
  return readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

describe('UI polish contract', () => {
  it('sets the document language from the active locale and keeps page text selectable', () => {
    const globalStyles = read('src/app/globals.css');

    expect(read('src/app/layout.tsx')).toContain('<html lang={locale}>');
    expect(globalStyles).not.toMatch(/body\s*\{[\s\S]*select-none/);
    expect(globalStyles).toMatch(/body\s*\{[\s\S]*user-select:\s*text/);
    expect(globalStyles).toMatch(/body\s*\{[\s\S]*-webkit-user-select:\s*text/);
  });

  it('defines xs as a real Tailwind screen breakpoint', () => {
    expect(read('tailwind.config.ts')).toMatch(/screens:\s*\{[\s\S]*xs:\s*["']375px["']/);
  });

  it('allows optimized UploadThing images', () => {
    const expectedRemotePatterns = [
      {
        protocol: 'https',
        hostname: 'utfs.io',
        port: '',
        pathname: '/f/*',
        search: '',
      },
      {
        protocol: 'https',
        hostname: '3kv5vvupx6.ufs.sh',
        port: '',
        pathname: '/f/*',
        search: '',
      },
    ];
    const remotePatterns = nextConfig.images?.remotePatterns;
    expect(remotePatterns).toEqual(expectedRemotePatterns);
    if (!remotePatterns) throw new Error('expected exactly two remotePatterns');
    const matches = (src: string) =>
      remotePatterns.some((pattern) => matchRemotePattern(pattern, new URL(src)));

    const allowed = [
      'https://utfs.io/f/abc123.png',
      'https://3kv5vvupx6.ufs.sh/f/abc123.png',
      'https://utfs.io/f/abc123.png/',
      'https://utfs.io:443/f/abc123.png',
      'https://utfs.io/f/abc123.png?',
      'https://utfs.io/f/abc123.png#x',
      'https://utfs.io/f/a%2Fb',
    ];
    const denied = [
      'http://utfs.io/f/a',
      'https://utfs.io:8443/f/a',
      'https://utfs.io/f/a?x=1',
      'https://utfs.io/x/a',
      'https://utfs.io/f/a/b',
      'https://utfs.io/f/',
      'https://utfs.io/',
      'https://abc.ufs.sh/f/a',
      'https://ufs.sh/f/a',
      'https://x.3kv5vvupx6.ufs.sh/f/a',
      'https://3kv5vvupx6.ufs.sh/x/a',
      'https://3kv5vvupx6.ufs.sh:8443/f/a',
      'https://3kv5vvupx6.ufs.sh/f/a?x=1',
      'http://3kv5vvupx6.ufs.sh/f/a',
      'https://utfsXio/f/a',
      'https://evil.example/f/a',
    ];
    for (const src of allowed) {
      expect(matches(src), src).toBe(true);
    }
    for (const src of denied) {
      expect(matches(src), src).toBe(false);
    }
  });

  it('uses next/image on user-facing custom image surfaces', () => {
    const categoryPages = [
      'src/app/categories/page.tsx',
      'src/app/categories/[categoryId]/products/page.tsx',
    ];
    for (const file of categoryPages) {
      const source = read(file);
      expect(source, file).toContain(
        "import { CategoryIcon } from '@/components/catalog/CategoryIcon'"
      );
      expect(source, file).toMatch(/<CategoryIcon\b/);
      expect(source, file).not.toContain('<img');
    }

    const categoryIcon = read('src/components/catalog/CategoryIcon.tsx');
    expect(categoryIcon).toContain("import Image from 'next/image'");
    expect(categoryIcon).toMatch(/<Image\b\s+src=\{category\.imageUrl\}/);
    expect(categoryIcon).not.toContain('<img');

    // Every surface where a shopper sees a product goes through the one ProductImage (AGE-2088),
    // which owns next/image and the load-error fallback; none renders a picture of its own.
    const productImage = read('src/components/ui/ProductImage.tsx');
    expect(productImage).toContain("import Image from 'next/image'");
    expect(productImage).toContain('onError=');
    expect(productImage).toContain('<ProductPlaceholder');
    expect(productImage).not.toContain('<img');

    const productSurfaces = [
      'src/app/history/page.tsx',
      'src/components/FavoritesSection.tsx',
      'src/components/favorites/FavoriteCard.tsx',
      'src/components/products/OwnVariantForm.tsx',
      'src/components/products/PendingEmojiActions.tsx',
      'src/components/products/ProductCard.tsx',
      'src/components/products/ProductCardList.tsx',
      'src/components/products/ProductSearchRows.tsx',
      'src/components/products/VariantMenu.tsx',
      'src/components/shopping/ShoppingListItem.tsx',
    ];

    for (const file of productSurfaces) {
      const source = read(file);
      expect(source, file).toContain("import { ProductImage } from '@/components/ui/ProductImage'");
      expect(source, file).toMatch(/<ProductImage\b/);
      expect(source, file).not.toContain("from 'next/image'");
      expect(source, file).not.toContain('<img');
    }

    // Both searches show their products through the shared rows and add no picture of their own.
    for (const file of [
      'src/components/ProductSearch.tsx',
      'src/components/family/FamilyProductSearch.tsx',
    ]) {
      const source = read(file);
      expect(source, file).toMatch(/<ProductSearchRows\b/);
      expect(source, file).not.toContain("from 'next/image'");
      expect(source, file).not.toContain('<img');
    }
  });
});
