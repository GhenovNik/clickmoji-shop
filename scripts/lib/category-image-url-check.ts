import ts from 'typescript';
import nextConfig from '../../next.config';
import {
  DEFAULT_HTTP_CONCURRENCY,
  DEFAULT_HTTP_TIMEOUT_MS,
  isStorefrontImageUrl,
  mapWithConcurrency,
  parseSafeHttpUrl,
  probeImageUrl,
  SafeOperationalError,
} from '../../src/lib/services/catalog-image-http';

export type SeedCategoryRecord = {
  name: string;
  nameEn: string | null;
  imageUrl: string | null;
};

export type PublicCategoryRecord = {
  id?: string;
  name: string;
  nameEn?: string | null;
  emoji?: string | null;
  isCustom?: boolean;
  imageUrl?: string | null;
  order?: number;
};

export type CategoryUrlCheckSource = 'seed' | 'public-api';

export type CategoryUrlCheckEntry = {
  source: CategoryUrlCheckSource;
  name: string;
  nameEn: string | null;
  url: string | null;
  allowedByConfig: boolean | null;
  status: string;
  ok: boolean;
};

export type CategoryImageUrlReport = {
  remotePatterns: string[];
  seedCategoryCount: number;
  seedImageCount: number;
  publicApiUrl: string | null;
  publicCategoryCount: number;
  entries: CategoryUrlCheckEntry[];
  checkedCount: number;
  okCount: number;
  failedCount: number;
  emojiOnlyCount: number;
  exitCode: 0 | 1;
};

function readStringLiteralProperty(
  obj: ts.ObjectLiteralExpression,
  propName: string
): string | null | undefined {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name)
      ? prop.name.text
      : ts.isStringLiteral(prop.name)
        ? prop.name.text
        : null;
    if (key !== propName) continue;
    if (
      ts.isStringLiteral(prop.initializer) ||
      ts.isNoSubstitutionTemplateLiteral(prop.initializer)
    ) {
      return prop.initializer.text;
    }
    if (prop.initializer.kind === ts.SyntaxKind.NullKeyword) {
      return null;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Parses top-level `const categories = [...]` entries from `prisma/seed.ts` without executing it.
 * Ignores nested `products` arrays and commented-out lines.
 */
export function extractSeedCategories(seedSource: string): SeedCategoryRecord[] {
  const sourceFile = ts.createSourceFile(
    'seed.ts',
    seedSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const results: SeedCategoryRecord[] = [];

  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'categories' &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements) {
        if (!ts.isObjectLiteralExpression(element)) continue;
        const name = readStringLiteralProperty(element, 'name');
        const nameEn = readStringLiteralProperty(element, 'nameEn');
        const imageUrl = readStringLiteralProperty(element, 'imageUrl');
        if (typeof name === 'string') {
          results.push({
            name,
            nameEn: typeof nameEn === 'string' ? nameEn : null,
            imageUrl: typeof imageUrl === 'string' ? imageUrl : null,
          });
        }
      }
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return results;
}

/**
 * Returns formatted `next.config.ts` `images.remotePatterns` entries so the check output records
 * the active storefront image allow-list alongside probed URLs.
 */
export function formatRemotePatterns(): string[] {
  const patterns = nextConfig.images?.remotePatterns ?? [];
  return patterns.map((pattern) => {
    if (pattern instanceof URL) {
      return pattern.toString();
    }
    const protocol = pattern.protocol ?? '*';
    const port = pattern.port ? `:${pattern.port}` : '';
    const pathname = pattern.pathname ?? '/**';
    return `${protocol}://${pattern.hostname}${port}${pathname}`;
  });
}

function sanitizeLabel(value: string): string {
  return value.replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').trim() || '(unnamed)';
}

type PendingCheckItem = {
  source: CategoryUrlCheckSource;
  name: string;
  nameEn: string | null;
  url: string | null;
  requireUrl: boolean;
};

async function fetchPublicCategories(
  apiUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  requireHttps: boolean
): Promise<PublicCategoryRecord[]> {
  const parsed = parseSafeHttpUrl(apiUrl, requireHttps);
  if (!parsed) {
    throw new SafeOperationalError('INVALID_API_URL', 'Public categories API URL is invalid');
  }

  let response: Response;
  try {
    response = await fetchImpl(parsed.toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new SafeOperationalError('API_NETWORK_ERROR', 'Failed to fetch public categories API');
  }

  if (!response.ok) {
    throw new SafeOperationalError(
      'API_HTTP_ERROR',
      `Public categories API returned HTTP ${response.status}`
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new SafeOperationalError(
      'API_INVALID_JSON',
      'Public categories API did not return valid JSON'
    );
  }

  if (!Array.isArray(payload)) {
    throw new SafeOperationalError(
      'API_INVALID_SHAPE',
      'Public categories API response must be a JSON array'
    );
  }

  return payload.map((item) => {
    if (!item || typeof item !== 'object') {
      throw new SafeOperationalError(
        'API_INVALID_SHAPE',
        'Public categories API returned a non-object entry'
      );
    }
    const row = item as Record<string, unknown>;
    return {
      id: typeof row.id === 'string' ? row.id : undefined,
      name: typeof row.name === 'string' ? row.name : '(unnamed)',
      nameEn: typeof row.nameEn === 'string' ? row.nameEn : null,
      emoji: typeof row.emoji === 'string' ? row.emoji : null,
      isCustom: Boolean(row.isCustom),
      imageUrl: typeof row.imageUrl === 'string' ? row.imageUrl : null,
      order: typeof row.order === 'number' ? row.order : undefined,
    };
  });
}

/**
 * Checks category image URLs declared in `prisma/seed.ts`, validates them against
 * `next.config.ts` `images.remotePatterns`, and optionally checks the live public storefront
 * categories API. Requires no secrets or database credentials.
 */
export async function checkCategoryImageUrls(options: {
  seedSource: string;
  apiUrl?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  concurrency?: number;
  requireHttps?: boolean;
  allowListCheck?: (url: string) => boolean;
}): Promise<CategoryImageUrlReport> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const requireHttps = options.requireHttps ?? true;
  const allowListCheck = options.allowListCheck ?? isStorefrontImageUrl;

  const remotePatterns = formatRemotePatterns();
  const seedCategories = extractSeedCategories(options.seedSource);
  const publicCategories = options.apiUrl
    ? await fetchPublicCategories(options.apiUrl, fetchImpl, timeoutMs, requireHttps)
    : [];

  const pending: PendingCheckItem[] = [];
  let emojiOnlyCount = 0;
  let seedImageCount = 0;

  for (const cat of seedCategories) {
    const trimmed = cat.imageUrl?.trim() ?? '';
    if (trimmed) {
      seedImageCount++;
      pending.push({
        source: 'seed',
        name: sanitizeLabel(cat.name),
        nameEn: cat.nameEn ? sanitizeLabel(cat.nameEn) : null,
        url: cat.imageUrl,
        requireUrl: true,
      });
    } else {
      emojiOnlyCount++;
    }
  }

  for (const cat of publicCategories) {
    const trimmed = cat.imageUrl?.trim() ?? '';
    if (trimmed) {
      pending.push({
        source: 'public-api',
        name: sanitizeLabel(cat.name),
        nameEn: cat.nameEn ? sanitizeLabel(cat.nameEn) : null,
        url: cat.imageUrl ?? null,
        requireUrl: Boolean(cat.isCustom),
      });
    } else if (cat.isCustom) {
      pending.push({
        source: 'public-api',
        name: sanitizeLabel(cat.name),
        nameEn: cat.nameEn ? sanitizeLabel(cat.nameEn) : null,
        url: null,
        requireUrl: true,
      });
    } else {
      emojiOnlyCount++;
    }
  }

  const entries = await mapWithConcurrency(
    pending,
    options.concurrency ?? DEFAULT_HTTP_CONCURRENCY,
    async (item): Promise<CategoryUrlCheckEntry> => {
      if (!item.url || !item.url.trim()) {
        return {
          source: item.source,
          name: item.name,
          nameEn: item.nameEn,
          url: null,
          allowedByConfig: null,
          status: 'MISSING_URL',
          ok: false,
        };
      }

      const allowedByConfig = allowListCheck(item.url);
      const probe = await probeImageUrl(item.url, {
        fetchImpl,
        timeoutMs,
        maxBytes: options.maxBytes,
        requireHttps,
      });

      if (!probe.ok) {
        const status = probe.kind === 'NON_200_HTTP' ? `HTTP ${probe.status ?? 0}` : probe.kind;
        return {
          source: item.source,
          name: item.name,
          nameEn: item.nameEn,
          url: item.url,
          allowedByConfig,
          status,
          ok: false,
        };
      }

      if (!allowedByConfig) {
        return {
          source: item.source,
          name: item.name,
          nameEn: item.nameEn,
          url: item.url,
          allowedByConfig: false,
          status: 'DISALLOWED_HOST',
          ok: false,
        };
      }

      return {
        source: item.source,
        name: item.name,
        nameEn: item.nameEn,
        url: item.url,
        allowedByConfig: true,
        status: `HTTP 200 (${probe.contentType})`,
        ok: true,
      };
    }
  );

  const okCount = entries.filter((e) => e.ok).length;
  const failedCount = entries.length - okCount;

  return {
    remotePatterns,
    seedCategoryCount: seedCategories.length,
    seedImageCount,
    publicApiUrl: options.apiUrl ?? null,
    publicCategoryCount: publicCategories.length,
    entries,
    checkedCount: entries.length,
    okCount,
    failedCount,
    emojiOnlyCount,
    exitCode: failedCount > 0 ? 1 : 0,
  };
}

export function formatCategoryImageReportLines(report: CategoryImageUrlReport): string[] {
  const lines: string[] = [];
  lines.push(
    `Config remotePatterns (${report.remotePatterns.length}): ${report.remotePatterns.join(', ') || '(none)'}`
  );
  lines.push(
    `Seed categories: ${report.seedCategoryCount} total, ${report.seedImageCount} with imageUrl`
  );
  if (report.publicApiUrl) {
    lines.push(`Public API: ${report.publicApiUrl} (${report.publicCategoryCount} categories)`);
  } else {
    lines.push('Public API: skipped (--offline)');
  }

  for (const entry of report.entries) {
    const label = entry.nameEn ? `${entry.name} (${entry.nameEn})` : entry.name;
    const allowText =
      entry.allowedByConfig === null ? 'n/a' : entry.allowedByConfig ? 'allowed' : 'disallowed';
    const urlText = entry.url ?? '(empty)';
    lines.push(`[${entry.source}] ${label} | ${urlText} | config=${allowText} | ${entry.status}`);
  }

  lines.push(
    `Summary: checked=${report.checkedCount}, ok=${report.okCount}, failed=${report.failedCount}, emoji_only=${report.emojiOnlyCount}`
  );
  return lines;
}

export type CheckCategoryImagesCliOptions = {
  help: boolean;
  offline: boolean;
  apiUrl: string | null;
};

export function parseCheckCategoryImagesArgs(
  argv: readonly string[],
  defaultApiUrl: string
): CheckCategoryImagesCliOptions {
  let help = false;
  let offline = false;
  let apiUrl: string | null = defaultApiUrl;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--offline') {
      offline = true;
      apiUrl = null;
    } else if (arg === '--api-url') {
      const value = argv[i + 1];
      if (!value) {
        throw new SafeOperationalError('INVALID_ARGUMENT', 'Option --api-url requires a value');
      }
      apiUrl = value;
      i++;
    } else {
      throw new SafeOperationalError('INVALID_ARGUMENT', `Unknown CLI argument: ${arg}`);
    }
  }

  if (offline && argv.includes('--api-url')) {
    throw new SafeOperationalError('INVALID_ARGUMENT', 'Cannot combine --offline with --api-url');
  }

  return { help, offline, apiUrl };
}
