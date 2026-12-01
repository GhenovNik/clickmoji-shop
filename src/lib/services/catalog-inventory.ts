import { IMAGE_LANGUAGES } from '../image-languages';
import { productPictureCandidates } from '../product-image';
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  mapWithConcurrency,
  parseSafeHttpUrl,
  SafeOperationalError,
} from './catalog-image-http';

// Read-only catalogue inventory (AGE-1465): a SELECT of every catalogue record and a HEAD probe of
// every effective picture URL. It is the input of the regeneration planner, so it keeps stable
// record ids and never writes to the database. The export deliberately carries no URLs and no
// emoji field (an emoji value may be a URL): the planner only needs ids, names and picture states,
// and a URL-free file can be handed around.
//
// Only the UploadThing picture hosts are probed, on the first URL and on every redirect (AGE-1465
// #27). Any other host is reported without a request. The list is fixed here, not read from the
// storefront's next.config.ts, so a later widening of the storefront cannot widen the requests.

export const DEFAULT_SIZE_THRESHOLD_BYTES = 100_000;
export const DEFAULT_HEAD_CONCURRENCY = 8;
export const MAX_HEAD_CONCURRENCY = 16;
export const MAX_HEAD_REDIRECTS = 5;

// The UploadThing hosts that serve catalogue pictures: the legacy `utfs.io` and the app host
// `3kv5vvupx6.ufs.sh`. Verified against the real URL formats: `file.ufsUrl` of the uploader
// (src/app/api/uploadthing/core.ts) and the `/f/<key>` paths of docs/api.md and the delete route.
// The storefront allows the same two hosts (next.config.ts). The residual risk that DNS resolves
// these trusted CDN names to a private address is accepted (AGE-1465 #27): the hosts are the
// project's own UploadThing CDN and the connection is not pinned to an IP.
export const UPLOADTHING_PICTURE_HOSTS: readonly string[] = ['utfs.io', '3kv5vvupx6.ufs.sh'];

/**
 * True only for an https URL on one of the fixed UploadThing hosts, with no port other than the
 * default, no credentials, no query, and a `/f/<key>` path. A look-alike (`utfs.io.example.com`,
 * `x.utfs.io`, a trailing dot, an IP literal) is refused before any request.
 */
export function isUploadthingPictureUrl(rawUrl: string): boolean {
  const parsed = parseSafeHttpUrl(rawUrl, true);
  if (!parsed) return false;
  if (!UPLOADTHING_PICTURE_HOSTS.includes(parsed.hostname)) return false;
  if (parsed.port !== '' || parsed.search !== '') return false;
  return /^\/f\/[^/]+$/.test(parsed.pathname);
}

export type InventoryRecordKind = 'category' | 'product' | 'variant';

// The label under which the export reports a dictionary key outside IMAGE_LANGUAGES. The key text
// itself is never kept: the column is unconstrained JSON, so a key may hold a URL or a token
// (AGE-1465 #14).
export const UNRECOGNIZED_LOCALE_LABEL = 'unrecognized';

export type PictureSlot =
  // The main picture (`imageUrl`) shown for Russian or text-free records.
  | 'primary'
  // An entry of the `localizedImages` dictionary under a supported language (`ru` or `en`).
  | 'localized'
  // An entry under any other key. It stays in the audit; it is never exported by name.
  | 'unrecognizedLocale'
  // The legacy English column, used only when the dictionary has no `en` entry.
  | 'legacyEn';

export type PictureProbe = {
  present: boolean;
  httpStatus: number | null;
  deleted: boolean;
  redirected: boolean;
  sizeBytes: number | null;
  sizeUnknown: boolean;
  overLimit: boolean;
  error: string | null;
};

export type InventoryPicture = {
  slot: PictureSlot;
  // `ru` or `en` for a supported dictionary entry; null for every other slot.
  locale: string | null;
  // True when the storefront selector can pick this slot for a supported language (AGE-1465 #15).
  // A slot kept in the audit only (an unsupported language, the legacy column) is false.
  storefront: boolean;
  probe: PictureProbe;
};

export type InventoryVariant = {
  id: string;
  name: string;
  nameEn: string;
  productId: string;
  pictures: InventoryPicture[];
};

export type InventoryProduct = {
  id: string;
  name: string;
  nameEn: string;
  isCustom: boolean;
  categoryId: string;
  pictures: InventoryPicture[];
  variants: InventoryVariant[];
};

export type InventoryCategory = {
  id: string;
  name: string;
  nameEn: string;
  order: number;
  isCustom: boolean;
  pictures: InventoryPicture[];
  products: InventoryProduct[];
};

export type CatalogInventoryCounts = {
  categories: number;
  products: number;
  variants: number;
  records: number;
  // A record with no effective picture and every slot confirmed deleted (404/410), or no slot at all.
  recordsWithoutPicture: number;
  // A record with no effective picture whose slots are not all confirmed deleted: the probe could
  // not tell (503, a refused HEAD, a network error). It is not counted as missing.
  recordsPictureUnknown: number;
  productsWithoutPicture: number;
  productsPictureUnknown: number;
  // The legacy English column (imageUrlEn). The storefront does not read it: it is counted here only.
  legacyEnSlots: number;
  pictureSlots: number;
  primarySlots: number;
  // Dictionary entries under a supported language, counted per language (`ru`, `en`).
  localizedSlots: number;
  localizedByLocale: Record<string, number>;
  // Dictionary entries under any other key, reported as one number, never by key.
  unrecognizedLocaleSlots: number;
  checkedUrls: number;
  okSlots: number;
  deletedSlots: number;
  deletedRecords: number;
  redirectedSlots: number;
  overLimitSlots: number;
  overLimitRecords: number;
  unknownSizeSlots: number;
  unknownSizeRecords: number;
  errorSlots: number;
  errorRecords: number;
  unknownSlots: number;
};

export type CatalogInventory = {
  format: 'clickmoji-catalog-inventory';
  version: 1;
  generatedAt: string;
  source: string;
  sizeThresholdBytes: number;
  counts: CatalogInventoryCounts;
  categories: InventoryCategory[];
};

export type CatalogInventoryDbReader = {
  category: {
    findMany: (args: unknown) => Promise<
      Array<{
        id: string;
        name: string;
        nameEn: string;
        order: number;
        isCustom: boolean;
        imageUrl: string | null;
      }>
    >;
  };
  product: {
    findMany: (args: unknown) => Promise<
      Array<{
        id: string;
        name: string;
        nameEn: string;
        isCustom: boolean;
        imageUrl: string | null;
        imageUrlEn: string | null;
        localizedImages: unknown;
        categoryId: string;
        category: { name: string };
      }>
    >;
  };
  productVariant: {
    findMany: (args: unknown) => Promise<
      Array<{
        id: string;
        name: string;
        nameEn: string;
        imageUrl: string | null;
        imageUrlEn: string | null;
        localizedImages: unknown;
        productId: string;
        product: { name: string; category: { name: string } };
      }>
    >;
  };
  $transaction?: (
    fn: (tx: unknown) => Promise<unknown>,
    options?: { maxWait?: number; timeout?: number }
  ) => Promise<unknown>;
};

// The snapshot of the three catalogue reads runs in one interactive transaction. Prisma's default of
// five seconds can abort a slow connection or a large catalogue with DATABASE_READ_FAILED, so the
// bound is explicit (AGE-1465 #3): the operator may widen it with --db-timeout-ms, up to the maximum.
export const DEFAULT_DB_TIMEOUT_MS = 60_000;
export const MAX_DB_TIMEOUT_MS = 600_000;
// How long the transaction may wait for a pooled connection before it starts.
const DB_MAX_WAIT_MS = 10_000;

type RawPicture = {
  slot: PictureSlot;
  locale: string | null;
  url: string;
  storefront: boolean;
};

function filledUrl(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

// The effective picture slots of a record: the main URL, every dictionary entry, and the legacy
// English column only while the dictionary has no `en` (the app reads the dictionary first).
//
// Two things are decided here (AGE-1465 #14, #15):
// - a dictionary key outside IMAGE_LANGUAGES is an `unrecognizedLocale` slot with no locale: the key
//   text never leaves this function, because the column is unconstrained JSON;
// - a slot is a storefront picture only when the shared selector (productPictureCandidates, run for
//   every language of IMAGE_LANGUAGES) can return it. An `es`-only product therefore has none.
export function effectivePictures(record: {
  imageUrl?: string | null;
  imageUrlEn?: string | null;
  localizedImages?: unknown;
}): RawPicture[] {
  const pictures: RawPicture[] = [];
  const primary = filledUrl(record.imageUrl);

  const dictionary =
    record.localizedImages &&
    typeof record.localizedImages === 'object' &&
    !Array.isArray(record.localizedImages)
      ? (record.localizedImages as Record<string, unknown>)
      : {};
  // The set of URLs the storefront can show for a supported language. The text language of the main
  // picture only reorders the candidates, never adds or drops one, so it is not needed here.
  const selectable = { imageUrl: record.imageUrl ?? null, localizedImages: dictionary };
  const reachable = new Set(
    IMAGE_LANGUAGES.flatMap((language) => productPictureCandidates(selectable, language))
  );

  if (primary) {
    pictures.push({
      slot: 'primary',
      locale: null,
      url: primary,
      storefront: reachable.has(primary),
    });
  }
  let hasEnglish = false;
  for (const [locale, value] of Object.entries(dictionary)) {
    const url = filledUrl(value);
    if (!url) continue;
    if (locale === 'en') hasEnglish = true;
    if (IMAGE_LANGUAGES.includes(locale)) {
      pictures.push({ slot: 'localized', locale, url, storefront: reachable.has(url) });
    } else {
      pictures.push({ slot: 'unrecognizedLocale', locale: null, url, storefront: false });
    }
  }
  if (!hasEnglish) {
    const legacy = filledUrl(record.imageUrlEn);
    if (legacy) pictures.push({ slot: 'legacyEn', locale: 'en', url: legacy, storefront: false });
  }
  return pictures;
}

export type HeadPictureProbe =
  | {
      kind: 'present';
      httpStatus: number;
      redirected: boolean;
      sizeBytes: number | null;
      sizeUnknown: boolean;
      overLimit: boolean;
      contentType: string;
    }
  | { kind: 'deleted'; httpStatus: 404 | 410; redirected: boolean }
  | {
      kind: 'error';
      code:
        | 'INVALID_URL'
        | 'HOST_NOT_APPROVED'
        | 'TIMEOUT'
        | 'NETWORK_ERROR'
        | 'HEAD_UNSUPPORTED'
        | 'NOT_IMAGE'
        | 'NON_2XX'
        | 'TOO_MANY_REDIRECTS';
      httpStatus: number | null;
      redirected: boolean;
    };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (record.name === 'AbortError' || record.name === 'TimeoutError') return true;
  if (record.code === 'ETIMEDOUT' || record.code === 'UND_ERR_CONNECT_TIMEOUT') return true;
  if (record.cause && typeof record.cause === 'object') {
    const cause = record.cause as { name?: unknown; code?: unknown };
    return (
      cause.name === 'AbortError' ||
      cause.name === 'TimeoutError' ||
      cause.code === 'ETIMEDOUT' ||
      cause.code === 'UND_ERR_CONNECT_TIMEOUT'
    );
  }
  return false;
}

function parseSize(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const size = Number(value.trim());
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

/**
 * HEAD-only probe of one picture URL. It follows up to five redirects manually and classifies the
 * result as present, deleted (404/410), or unknown/error. A host that refuses HEAD (405/501) is
 * reported as unknown instead of falling back to GET, so the inventory never downloads a body.
 */
export async function probeHeadPicture(
  rawUrl: string,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    sizeThresholdBytes?: number;
    requireHttps?: boolean;
  }
): Promise<HeadPictureProbe> {
  const requireHttps = options?.requireHttps ?? true;
  const parsed = parseSafeHttpUrl(rawUrl, requireHttps);
  if (!parsed) return { kind: 'error', code: 'INVALID_URL', httpStatus: null, redirected: false };
  // The UploadThing picture hosts only. A URL elsewhere (a private or unknown host) is never requested.
  if (!isUploadthingPictureUrl(parsed.toString())) {
    return { kind: 'error', code: 'HOST_NOT_APPROVED', httpStatus: null, redirected: false };
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const threshold = options?.sizeThresholdBytes ?? DEFAULT_SIZE_THRESHOLD_BYTES;
  const deadline = Date.now() + timeoutMs;
  let current = parsed.toString();
  let redirected = false;

  for (let hop = 0; hop <= MAX_HEAD_REDIRECTS; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { kind: 'error', code: 'TIMEOUT', httpStatus: null, redirected };
    }
    let response: Response;
    try {
      response = await fetchImpl(current, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(remaining),
      });
    } catch (error) {
      return {
        kind: 'error',
        code: isTimeoutError(error) ? 'TIMEOUT' : 'NETWORK_ERROR',
        httpStatus: null,
        redirected,
      };
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_HEAD_REDIRECTS) {
        return {
          kind: 'error',
          code: 'TOO_MANY_REDIRECTS',
          httpStatus: response.status,
          redirected,
        };
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return { kind: 'error', code: 'INVALID_URL', httpStatus: response.status, redirected };
      }
      if (!parseSafeHttpUrl(next.toString(), requireHttps)) {
        return { kind: 'error', code: 'INVALID_URL', httpStatus: response.status, redirected };
      }
      // A redirect may leave the UploadThing hosts; the next hop is then never requested.
      if (!isUploadthingPictureUrl(next.toString())) {
        return {
          kind: 'error',
          code: 'HOST_NOT_APPROVED',
          httpStatus: response.status,
          redirected: true,
        };
      }
      current = next.toString();
      redirected = true;
      continue;
    }

    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: 'deleted', httpStatus: response.status, redirected };
    }
    if (response.status === 405 || response.status === 501) {
      await response.body?.cancel().catch(() => undefined);
      return {
        kind: 'error',
        code: 'HEAD_UNSUPPORTED',
        httpStatus: response.status,
        redirected,
      };
    }
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => undefined);
      return {
        kind: 'error',
        code: 'NON_2XX',
        httpStatus: response.status,
        redirected,
      };
    }

    const contentType = response.headers
      .get('content-type')
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase();
    if (!contentType || !contentType.startsWith('image/') || contentType === 'image/svg+xml') {
      await response.body?.cancel().catch(() => undefined);
      return { kind: 'error', code: 'NOT_IMAGE', httpStatus: response.status, redirected };
    }

    const sizeBytes = parseSize(response.headers.get('content-length'));
    await response.body?.cancel().catch(() => undefined);
    return {
      kind: 'present',
      httpStatus: response.status,
      redirected,
      sizeBytes,
      sizeUnknown: sizeBytes === null,
      overLimit: sizeBytes !== null && sizeBytes > threshold,
      contentType,
    };
  }

  return { kind: 'error', code: 'TOO_MANY_REDIRECTS', httpStatus: null, redirected };
}

export function pictureProbeFromHead(result: HeadPictureProbe): PictureProbe {
  if (result.kind === 'present') {
    return {
      present: true,
      httpStatus: result.httpStatus,
      deleted: false,
      redirected: result.redirected,
      sizeBytes: result.sizeBytes,
      sizeUnknown: result.sizeUnknown,
      overLimit: result.overLimit,
      error: null,
    };
  }
  if (result.kind === 'deleted') {
    return {
      present: false,
      httpStatus: result.httpStatus,
      deleted: true,
      redirected: result.redirected,
      sizeBytes: null,
      sizeUnknown: false,
      overLimit: false,
      error: null,
    };
  }
  return {
    present: false,
    httpStatus: result.httpStatus,
    deleted: false,
    redirected: result.redirected,
    sizeBytes: null,
    sizeUnknown: false,
    overLimit: false,
    error: result.code,
  };
}

// The audit covers every slot except the legacy English column, which the app never reads and which
// is counted apart. An unsupported-language entry stays in the audit (its probe is still reported).
function isEffectiveSlot(picture: InventoryPicture) {
  return picture.slot !== 'legacyEn';
}

// Whether the record has a picture is decided by the storefront selector alone (AGE-1465 #15): only
// a slot that productPictureCandidates can return for a supported language counts. A product with
// only an `es` entry that answers 200 has none.
function recordHasPicture(pictures: InventoryPicture[]) {
  return pictures.some((picture) => picture.storefront && picture.probe.present);
}

// True when no storefront slot is left, or every storefront slot is confirmed deleted (404/410).
// Anything else (an error, a refused HEAD, a 503) is unknown, not missing.
function recordIsConfirmedAbsent(pictures: InventoryPicture[]) {
  return pictures.every((picture) => !picture.storefront || picture.probe.deleted);
}

// Appends to a group in place: copying the whole group per insert made grouping quadratic.
function pushTo<T>(groups: Map<string, T[]>, key: string, item: T) {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
}

function recordHasFlag(pictures: InventoryPicture[], flag: 'deleted' | 'overLimit' | 'error') {
  return pictures.some((picture) => isEffectiveSlot(picture) && picture.probe[flag]);
}

function countPictures(
  records: Array<{ pictures: InventoryPicture[] }>,
  counts: CatalogInventoryCounts
) {
  for (const record of records) {
    if (!recordHasPicture(record.pictures)) {
      if (recordIsConfirmedAbsent(record.pictures)) counts.recordsWithoutPicture++;
      else counts.recordsPictureUnknown++;
    }
    if (recordHasFlag(record.pictures, 'deleted')) counts.deletedRecords++;
    if (recordHasFlag(record.pictures, 'overLimit')) counts.overLimitRecords++;
    if (record.pictures.some((p) => isEffectiveSlot(p) && p.probe.sizeUnknown)) {
      counts.unknownSizeRecords++;
    }
    if (recordHasFlag(record.pictures, 'error')) counts.errorRecords++;
    for (const picture of record.pictures) {
      if (!isEffectiveSlot(picture)) {
        counts.legacyEnSlots++;
        continue;
      }
      counts.pictureSlots++;
      if (picture.slot === 'primary') counts.primarySlots++;
      if (picture.slot === 'localized' && picture.locale !== null) {
        counts.localizedSlots++;
        // Only a language of IMAGE_LANGUAGES reaches this map (see effectivePictures). The map has a
        // null prototype, so a plain read never returns an inherited value.
        counts.localizedByLocale[picture.locale] =
          (counts.localizedByLocale[picture.locale] ?? 0) + 1;
      }
      if (picture.slot === 'unrecognizedLocale') counts.unrecognizedLocaleSlots++;
      const probe = picture.probe;
      if (probe.present) counts.okSlots++;
      if (probe.deleted) counts.deletedSlots++;
      if (probe.redirected) counts.redirectedSlots++;
      if (probe.overLimit) counts.overLimitSlots++;
      if (probe.sizeUnknown) counts.unknownSizeSlots++;
      if (probe.error) {
        counts.errorSlots++;
        counts.unknownSlots++;
      }
    }
  }
}

// Prisma may put the PostgreSQL code in meta.code (raw SQL errors) or in the adapter's
// nested cause. Read only these structured fields. Messages, queries and connection details
// must never become part of an inventory diagnostic.
function databaseDiagnostic(error: unknown): string | undefined {
  let prismaCode: string | undefined;
  let sqlState: string | undefined;
  let validationError = false;
  let layer = [error];
  for (let depth = 0; depth < 4 && layer.length > 0; depth++) {
    const next: unknown[] = [];
    for (const item of layer) {
      if (!item || typeof item !== 'object') continue;
      const part = item as Record<string, unknown>;
      validationError ||= part.name === 'PrismaClientValidationError';
      for (const code of [part.code, part.errorCode, part.originalCode]) {
        if (typeof code !== 'string' || code.length !== 5) continue;
        if (/^P[0-9]{4}$/.test(code)) prismaCode ??= code;
        else if (/^[0-9A-Z]{5}$/.test(code)) sqlState ??= code;
      }
      next.push(part.meta, part.cause, part.driverAdapterError);
    }
    layer = next;
  }
  const codes = [
    prismaCode ? `PRISMA_${prismaCode}` : validationError ? 'PRISMA_VALIDATION' : undefined,
    sqlState ? `SQLSTATE_${sqlState}` : undefined,
  ].filter(Boolean);
  return codes.length ? codes.join(' ') : undefined;
}

export class InventoryDatabaseReadError extends SafeOperationalError {
  constructor(
    readonly phase: 'TRANSACTION_SETUP' | 'CATALOG_READ',
    error: unknown
  ) {
    super('DATABASE_READ_FAILED', 'Failed to read catalogue inventory');
    this.diagnostic = databaseDiagnostic(error);
  }

  readonly diagnostic: string | undefined;
}

async function readCatalogRows(db: CatalogInventoryDbReader, dbTimeoutMs: number) {
  const run = async (reader: CatalogInventoryDbReader) => {
    const [categories, products, variants] = await Promise.all([
      reader.category.findMany({
        select: {
          id: true,
          name: true,
          nameEn: true,
          order: true,
          isCustom: true,
          imageUrl: true,
        },
        orderBy: { order: 'asc' },
      }),
      reader.product.findMany({
        where: { isGlobal: true },
        select: {
          id: true,
          name: true,
          nameEn: true,
          isCustom: true,
          imageUrl: true,
          imageUrlEn: true,
          localizedImages: true,
          categoryId: true,
          category: { select: { name: true } },
        },
        orderBy: [{ category: { order: 'asc' } }, { name: 'asc' }],
      }),
      reader.productVariant.findMany({
        where: { product: { isGlobal: true } },
        select: {
          id: true,
          name: true,
          nameEn: true,
          imageUrl: true,
          imageUrlEn: true,
          localizedImages: true,
          productId: true,
          product: { select: { name: true, category: { select: { name: true } } } },
        },
        orderBy: [{ product: { name: 'asc' } }, { name: 'asc' }],
      }),
    ]);
    return { categories, products, variants };
  };

  if (typeof db.$transaction === 'function') {
    return db.$transaction(
      async (tx) => {
        const maybeRaw = tx as unknown as {
          $executeRawUnsafe?: (sql: string) => Promise<unknown>;
        };
        if (typeof maybeRaw.$executeRawUnsafe === 'function') {
          // One snapshot for the three reads: under READ COMMITTED a change between them could leave a
          // product whose category is absent from the export, and the raw totals would not match.
          try {
            await maybeRaw.$executeRawUnsafe(
              'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'
            );
          } catch (error) {
            throw new InventoryDatabaseReadError('TRANSACTION_SETUP', error);
          }
        }
        return run(tx as unknown as CatalogInventoryDbReader);
      },
      { maxWait: DB_MAX_WAIT_MS, timeout: dbTimeoutMs }
    ) as Promise<Awaited<ReturnType<typeof run>>>;
  }
  return run(db);
}

/**
 * Builds the read-only inventory. Every unique URL is probed once with HEAD; the counts are per
 * record slot. The export contains ids, names and picture states only, never URLs or credentials.
 */
export async function buildCatalogInventory(
  db: CatalogInventoryDbReader,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    // The bound of the catalogue snapshot transaction, in milliseconds (not the HEAD timeout).
    dbTimeoutMs?: number;
    concurrency?: number;
    sizeThresholdBytes?: number;
    generatedAt?: string;
    source?: string;
  }
): Promise<CatalogInventory> {
  // A bad bound is the caller's mistake, not a database failure: it is refused before any read.
  const dbTimeoutMs = options?.dbTimeoutMs ?? DEFAULT_DB_TIMEOUT_MS;
  if (!Number.isInteger(dbTimeoutMs) || dbTimeoutMs < 1 || dbTimeoutMs > MAX_DB_TIMEOUT_MS) {
    throw new RangeError(`dbTimeoutMs must be an integer from 1 to ${MAX_DB_TIMEOUT_MS}`);
  }
  const concurrency = options?.concurrency ?? DEFAULT_HEAD_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_HEAD_CONCURRENCY) {
    throw new RangeError(`concurrency must be an integer from 1 to ${MAX_HEAD_CONCURRENCY}`);
  }
  let rows: Awaited<ReturnType<typeof readCatalogRows>>;
  try {
    rows = await readCatalogRows(db, dbTimeoutMs);
  } catch (error) {
    if (error instanceof SafeOperationalError) throw error;
    throw new InventoryDatabaseReadError('CATALOG_READ', error);
  }

  // Categories have no English column or dictionary, so those fields are optional here.
  const records: Array<{
    imageUrl?: string | null;
    imageUrlEn?: string | null;
    localizedImages?: unknown;
  }> = [...rows.categories, ...rows.products, ...rows.variants];
  const rawByRecord = records.map((record) => effectivePictures(record));

  const uniqueUrls = [...new Set(rawByRecord.flatMap((pictures) => pictures.map((p) => p.url)))];
  const probes = new Map<string, PictureProbe>();
  const results = await mapWithConcurrency(uniqueUrls, concurrency, (url) =>
    probeHeadPicture(url, {
      fetchImpl: options?.fetchImpl,
      timeoutMs: options?.timeoutMs,
      sizeThresholdBytes: options?.sizeThresholdBytes,
    })
  );
  uniqueUrls.forEach((url, index) => probes.set(url, pictureProbeFromHead(results[index]!)));

  const toInventoryPictures = (raw: RawPicture[]): InventoryPicture[] =>
    raw.map((picture) => ({
      slot: picture.slot,
      locale: picture.locale,
      storefront: picture.storefront,
      probe: probes.get(picture.url)!,
    }));

  const categoryProducts = new Map<string, InventoryProduct[]>();
  const variantsByProduct = new Map<string, InventoryVariant[]>();
  const variantOffset = rows.categories.length + rows.products.length;
  rows.variants.forEach((variant, index) => {
    const entry: InventoryVariant = {
      id: variant.id,
      name: variant.name,
      nameEn: variant.nameEn,
      productId: variant.productId,
      pictures: toInventoryPictures(rawByRecord[variantOffset + index]!),
    };
    pushTo(variantsByProduct, variant.productId, entry);
  });
  rows.products.forEach((product, index) => {
    const entry: InventoryProduct = {
      id: product.id,
      name: product.name,
      nameEn: product.nameEn,
      isCustom: product.isCustom,
      categoryId: product.categoryId,
      pictures: toInventoryPictures(rawByRecord[rows.categories.length + index]!),
      variants: variantsByProduct.get(product.id) ?? [],
    };
    pushTo(categoryProducts, product.categoryId, entry);
  });

  const categories: InventoryCategory[] = rows.categories.map((category, index) => ({
    id: category.id,
    name: category.name,
    nameEn: category.nameEn,
    order: category.order,
    isCustom: category.isCustom,
    pictures: toInventoryPictures(rawByRecord[index]!),
    products: categoryProducts.get(category.id) ?? [],
  }));

  const counts: CatalogInventoryCounts = {
    categories: categories.length,
    products: rows.products.length,
    variants: rows.variants.length,
    records: categories.length + rows.products.length + rows.variants.length,
    recordsWithoutPicture: 0,
    recordsPictureUnknown: 0,
    productsWithoutPicture: 0,
    productsPictureUnknown: 0,
    legacyEnSlots: 0,
    pictureSlots: 0,
    primarySlots: 0,
    localizedSlots: 0,
    // Null prototype: a locale key taken from the database is a plain key, never an inherited one.
    localizedByLocale: Object.create(null) as Record<string, number>,
    unrecognizedLocaleSlots: 0,
    checkedUrls: uniqueUrls.length,
    okSlots: 0,
    deletedSlots: 0,
    deletedRecords: 0,
    redirectedSlots: 0,
    overLimitSlots: 0,
    overLimitRecords: 0,
    unknownSizeSlots: 0,
    unknownSizeRecords: 0,
    errorSlots: 0,
    errorRecords: 0,
    unknownSlots: 0,
  };

  countPictures(categories, counts);
  for (const product of categories.flatMap((category) => category.products)) {
    countPictures([product], counts);
    countPictures(product.variants, counts);
  }
  const products = categories.flatMap((category) => category.products);
  const withoutPicture = products.filter((product) => !recordHasPicture(product.pictures));
  counts.productsWithoutPicture = withoutPicture.filter((product) =>
    recordIsConfirmedAbsent(product.pictures)
  ).length;
  counts.productsPictureUnknown = withoutPicture.length - counts.productsWithoutPicture;

  return {
    format: 'clickmoji-catalog-inventory',
    version: 1,
    generatedAt: options?.generatedAt ?? new Date().toISOString(),
    source:
      options?.source ??
      'production catalogue SELECT (read-only) + HEAD picture probe; names, ids and states only',
    sizeThresholdBytes: options?.sizeThresholdBytes ?? DEFAULT_SIZE_THRESHOLD_BYTES,
    counts,
    categories,
  };
}

export function inventoryExitCode(counts: CatalogInventoryCounts): 0 | 1 {
  return counts.unknownSlots > 0 || counts.errorSlots > 0 ? 1 : 0;
}

export function formatInventorySummary(counts: CatalogInventoryCounts): string[] {
  return [
    `catalogue: ${counts.categories} categories, ${counts.products} products, ${counts.variants} variants`,
    `pictures: ${counts.pictureSlots} slots (${counts.primarySlots} primary, ${counts.localizedSlots} localized, ${counts.unrecognizedLocaleSlots} in an unrecognized language), ${counts.checkedUrls} unique URLs`,
    `ok=${counts.okSlots}, deleted=${counts.deletedSlots} (${counts.deletedRecords} records), over_limit=${counts.overLimitSlots} (${counts.overLimitRecords} records), unknown_size=${counts.unknownSizeSlots} (${counts.unknownSizeRecords} records), redirected=${counts.redirectedSlots}, errors=${counts.errorSlots} (${counts.errorRecords} records)`,
    `without picture: ${counts.recordsWithoutPicture} records, ${counts.productsWithoutPicture} products; unknown (not counted as missing): ${counts.recordsPictureUnknown} records, ${counts.productsPictureUnknown} products; legacy English column (not a picture the storefront reads): ${counts.legacyEnSlots} slots`,
  ];
}
