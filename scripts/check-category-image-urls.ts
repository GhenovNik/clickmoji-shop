import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { safeErrorTag, SafeOperationalError } from '../src/lib/services/catalog-image-http';
import {
  checkCategoryImageUrls,
  formatCategoryImageReportLines,
  parseCheckCategoryImagesArgs,
} from './lib/category-image-url-check';

// Secret-free check of category image URLs from prisma/seed.ts, next.config.ts remotePatterns,
// and (by default) the public storefront /api/categories endpoint.

function readDefaultPublicApiUrl(): string {
  const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { homepage?: string };
  const base = (pkg.homepage ?? 'https://clickmoji-shop.vercel.app').replace(/\/+$/, '');
  return `${base}/api/categories`;
}

const USAGE = [
  'Usage: npx tsx scripts/check-category-image-urls.ts [options]',
  '',
  'List category image URLs from prisma/seed.ts, next.config.ts remotePatterns, and the public',
  'storefront /api/categories endpoint, verifying HTTP 200 image bytes without any secret.',
  '',
  'Options:',
  '  --api-url <url>   Override the public categories API URL (default: package.json homepage)',
  '  --offline         Check only prisma/seed.ts and next.config.ts without fetching the API',
  '  -h, --help        Show this help message',
].join('\n');

async function main() {
  const defaultApiUrl = readDefaultPublicApiUrl();
  const options = parseCheckCategoryImagesArgs(process.argv.slice(2), defaultApiUrl);
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const seedSource = readFileSync(resolve('prisma/seed.ts'), 'utf8');
  const report = await checkCategoryImageUrls({
    seedSource,
    apiUrl: options.apiUrl,
  });

  for (const line of formatCategoryImageReportLines(report)) {
    console.log(line);
  }
  process.exitCode = report.exitCode;
}

main().catch((error: unknown) => {
  const tag = safeErrorTag(error);
  const message =
    error instanceof SafeOperationalError ? error.message : 'Unexpected failure checking URLs';
  console.error(`check-category-image-urls failed [${tag}]: ${message}`);
  process.exitCode = 1;
});
