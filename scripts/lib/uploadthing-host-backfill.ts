import { Prisma, type PrismaClient } from '@prisma/client';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { currentPictureUrl, CURRENT_PICTURE_HOST } from '../../src/lib/http-url';
import { IMAGE_LANGUAGES } from '../../src/lib/image-languages';
import { OperatorError } from '../../src/lib/operator-error';
import { mapWithConcurrency } from '../../src/lib/services/catalog-image-http';
import {
  DEFAULT_HEAD_CONCURRENCY,
  probeHeadPicture,
} from '../../src/lib/services/catalog-inventory';
import { canonicalStoredImageKey } from '../../src/lib/services/stored-image-references';

// All owners, including family products and private variants: a host change neither transfers a
// picture nor exposes it. Select only the columns in this list, never users or personal pictures.
const fields: Record<string, string[]> = {
  products: ['imageUrl', 'imageUrlEn', 'localizedImages', 'emoji'],
  product_variants: ['imageUrl', 'imageUrlEn', 'localizedImages'],
  categories: ['imageUrl', 'emoji'],
  emoji_library_items: ['imageUrl'],
  list_history_items: ['productImageUrl', 'productImageUrlEn', 'localizedImages'],
};

type Database = Pick<PrismaClient, '$transaction'>;
type Change = { table: string; column: string; locale: string | null; id: string; old: string };
type Plan = {
  changes: Change[];
  collisions: string[];
  blocked: { key: string; state: string }[];
};

const label = (table: string, column: string, locale: string | null) =>
  `${table}.${column}${locale === null ? '' : `.${locale}`}`;

// Identifiers come exclusively from fields (also checked on revert), never a row or locale.
const identifier = (name: string) => Prisma.raw(`"${name}"`);

function pictureEntries(column: string, value: unknown): [string | null, unknown][] {
  if (value === null) return [];
  if (column !== 'localizedImages') return [[null, value]];
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new OperatorError('localizedImages is not a dictionary');
  }
  return Object.entries(value);
}

export function planHostBackfill(db: Database) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const counts: Record<string, number> = {};
      const unknown: Record<string, number> = {};
      const changes: Change[] = [];
      const keys = new Set<string>();
      const library = new Set<string>();

      function inspect(
        table: string,
        id: string,
        column: string,
        locale: string | null,
        old: unknown
      ) {
        if (old === null || old === '') return;
        const field = label(table, column, locale);
        if (typeof old === 'string' && currentPictureUrl(old) !== old) {
          counts[field] = (counts[field] ?? 0) + 1;
          if (locale !== null) counts[`${table}.${column}`]++;
          if (column === 'emoji') return; // report only
          changes.push({ table, column, locale, id, old });
          keys.add(canonicalStoredImageKey(old)!);
          return;
        }
        if (
          column === 'emoji' ||
          (typeof old === 'string' && old.startsWith('/api/personal-emoji/'))
        )
          return;
        const key = typeof old === 'string' && canonicalStoredImageKey(old);
        if (key && old === `https://${CURRENT_PICTURE_HOST}/f/${key}`) {
          if (table === 'emoji_library_items') library.add(key);
          return;
        }
        // Never print unknown URL text (it could include a signature).
        unknown[field] = (unknown[field] ?? 0) + 1;
      }

      for (const [table, columns] of Object.entries(fields)) {
        for (const column of columns) {
          counts[`${table}.${column}`] = 0;
          if (column === 'localizedImages') {
            for (const locale of IMAGE_LANGUAGES) counts[label(table, column, locale)] = 0;
          }
        }
        const rows = await tx.$queryRaw<Array<{ id: string } & Record<string, unknown>>>`
        SELECT id, ${Prisma.join(columns.map(identifier))} FROM ${identifier(table)} ORDER BY id`;
        for (const row of rows) {
          for (const column of columns) {
            for (const [locale, value] of pictureEntries(column, row[column])) {
              inspect(table, row.id, column, locale, value);
            }
          }
        }
      }
      const collisions = changes
        .filter((c) => c.table === 'emoji_library_items')
        .map((c) => canonicalStoredImageKey(c.old)!)
        .filter((key) => library.has(key));
      const blocked = (
        await tx.storedImageFile.findMany({
          where: { state: { not: 'active' } },
          select: { key: true, state: true },
          orderBy: { key: 'asc' },
        })
      ).filter((row) => keys.has(row.key));
      return { changes, counts, unknown, collisions, blocked };
    },
    { isolationLevel: 'RepeatableRead', timeout: 60_000 }
  );
}

function outsideRepository(file: string) {
  const path = resolve(file);
  const parent = realpathSync(dirname(path));
  for (let dir = parent; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git')))
      throw new OperatorError('Keep the backup outside the repository');
    if (dir === dirname(dir)) break;
  }
  return join(parent, basename(path));
}

// A backup can only describe an exact host change. Derive the destination again, never trust
// a new URL, SQL identifier or arbitrary replacement value supplied in a file.
function groupsOf(changes: Change[]) {
  const groups = new Map<string, Change[]>();
  if (!Array.isArray(changes)) throw new OperatorError('Invalid backup');
  for (const change of changes) {
    const { table, column, locale, id, old } = change ?? {};
    if (
      typeof table !== 'string' ||
      !Object.hasOwn(fields, table) ||
      !fields[table].includes(column) ||
      column === 'emoji' ||
      (column === 'localizedImages' ? typeof locale !== 'string' : locale !== null) ||
      typeof id !== 'string' ||
      typeof old !== 'string' ||
      currentPictureUrl(old) === old
    ) {
      throw new OperatorError('Invalid backup entry');
    }
    const field = label(table, column, locale);
    const group = groups.get(field) ?? [];
    group.push(change);
    groups.set(field, group);
  }
  return groups;
}

// One parameterized batch per field/language, not a network round trip per picture. Raw SQL
// preserves updatedAt. A locale edit guards and replaces only that entry, not its neighbours.
async function writeChanges(db: Database, changes: Change[], backup?: string) {
  const groups = groupsOf(changes);
  await db.$transaction(
    async (tx) => {
      for (const [field, group] of groups) {
        const { table, column, locale } = group[0];
        const target = identifier(table);
        const col = identifier(column);
        const pairs = group.map(({ id, old }) => {
          const next = currentPictureUrl(old);
          return backup ? { id, src: old, dst: next } : { id, src: next, dst: old };
        });
        const batch = Prisma.sql`jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS b(id text, src text, dst text)`;
        const value =
          locale === null ? Prisma.sql`t.${col}` : Prisma.sql`t.${col} ->> ${locale}::text`;
        const replacement =
          locale === null
            ? Prisma.sql`b.dst`
            : Prisma.sql`jsonb_set(t.${col}, ARRAY[${locale}]::text[], to_jsonb(b.dst), false)`;
        const written = await tx.$executeRaw`
        UPDATE ${target} AS t SET ${col} = ${replacement} FROM ${batch}
        WHERE t.id = b.id AND ${value} = b.src`;
        if (written !== group.length)
          throw new OperatorError(`Value changed in ${field}; rolling back`);
        const [read] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM ${target} AS t JOIN ${batch} ON t.id = b.id WHERE ${value} = b.dst`;
        if (read.n !== group.length) throw new OperatorError(`Verification failed in ${field}`);
      }
      // Fail the transaction if the private, exclusive file cannot be flushed before commit.
      if (backup) {
        try {
          writeFileSync(backup, JSON.stringify({ version: 1, changes }), {
            flag: 'wx',
            mode: 0o600,
            flush: true,
          });
        } catch {
          throw new OperatorError('Cannot create backup; supply a new writable path');
        }
      }
    },
    { isolationLevel: 'Serializable', timeout: 120_000 }
  );
}

export async function applyHostBackfill(db: Database, plan: Plan, file: string, fetchImpl = fetch) {
  const backup = outsideRepository(file);
  if (plan.collisions.length) throw new OperatorError('Library URL collision; no writes');
  if (plan.blocked.length) throw new OperatorError('Unavailable storage keys; no writes');
  if (existsSync(backup)) throw new OperatorError('Backup already exists');
  // Keep HTTP out of the write transaction. Only probe the exact new host, never an opaque URL.
  const urls = new Set(plan.changes.map(({ old }) => currentPictureUrl(old)));
  await mapWithConcurrency([...urls], DEFAULT_HEAD_CONCURRENCY, async (url) => {
    const probe = await probeHeadPicture(url, { fetchImpl });
    if (probe.kind !== 'present' || probe.httpStatus !== 200 || probe.redirected) {
      throw new OperatorError(
        `HEAD failed for ${canonicalStoredImageKey(url)}: ${probe.kind === 'error' ? probe.code : probe.httpStatus}`
      );
    }
  });
  await writeChanges(db, plan.changes, backup);
}

export async function revertHostBackfill(db: Database, file: string) {
  const backup = JSON.parse(readFileSync(outsideRepository(realpathSync(file)), 'utf8'));
  if (backup?.version !== 1) throw new OperatorError('Invalid backup version');
  await writeChanges(db, backup.changes);
  return backup.changes.length;
}
