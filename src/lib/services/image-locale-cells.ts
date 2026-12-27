import { Prisma, type PrismaClient } from '@prisma/client';
import { IMAGE_LANGUAGES } from '../image-languages';
import { localizedImagesOf, TEXT_LOCALE_NONE } from '../product-image';
import { isUploadthingPictureUrl } from '../http-url';
import {
  imageLocaleMembership,
  LIBRARY_PICTURE,
  readImageLocaleCatalog,
} from './image-locale-membership';

type LocaleCell = { sourceRef: string; groupKey: string; locale: string; imageUrl: string };
type AuditFinding = { kind: 'product' | 'variant'; id: string; name: string } & (
  | { reason: 'связь не подтверждена'; actual: string }
  | { reason: 'неоднозначное членство'; groups: string[] }
  | {
      reason:
        'пропущенная привязка' | 'несовпадающая привязка' | 'несколько ячеек для пары группа/язык';
      group: string;
      locale: string | null;
      expected: string[];
      actual: string | null;
      mainImageUrl: string | null;
      mainTextLocale: string | null;
    }
);

export class ImageLocaleConflict extends Error {}
export class InvalidImageLocaleCell extends Error {}

function parseLocaleCell(input: unknown): LocaleCell {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidImageLocaleCell('Ожидается объект ячейки');
  }
  const { sourceRef, groupKey, locale, imageUrl } = input as Partial<LocaleCell>;
  if (
    typeof locale !== 'string' ||
    !IMAGE_LANGUAGES.includes(locale) ||
    typeof sourceRef !== 'string' ||
    sourceRef.length > 200 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*#[1-9][0-9]*(?::[a-z]+)?$/.test(sourceRef) ||
    (sourceRef.includes(':') && !sourceRef.endsWith(`:${locale}`)) ||
    typeof groupKey !== 'string' ||
    !groupKey.trim() ||
    groupKey !== groupKey.trim() ||
    groupKey.length > 200 ||
    typeof imageUrl !== 'string' ||
    imageUrl !== imageUrl.trim() ||
    !isUploadthingPictureUrl(imageUrl)
  ) {
    throw new InvalidImageLocaleCell('Некорректные sourceRef, groupKey, locale или адрес ячейки');
  }
  return { sourceRef, groupKey, locale, imageUrl };
}

export async function importImageLocaleCell(
  db: PrismaClient,
  input: unknown,
  { addOnly = false } = {}
) {
  const cell = parseLocaleCell(input);

  return db.$transaction(
    async (tx) => {
      // Take the locks before any reads to exclude changes to membership and new (group, locale)
      // rows. EXCLUSIVE also sequences catalogue editors that start with SELECT FOR UPDATE.
      // READ COMMITTED sees a preceding writer's commit after the wait. Plain reads stay online.
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      await tx.$executeRaw`LOCK TABLE emoji_library_items, products, product_variants
      IN EXCLUSIVE MODE`;

      const library = await tx.emojiLibraryItem.findMany({
        select: LIBRARY_PICTURE,
        orderBy: { id: 'asc' },
      });
      const current = library.find((row) => row.sourceRef === cell.sourceRef);
      if (
        current &&
        (current.groupKey !== cell.groupKey ||
          current.locale !== cell.locale ||
          current.source !== 'batch')
      ) {
        throw new ImageLocaleConflict('Эта ячейка принадлежит другому источнику, группе или языку');
      }
      // A bulk language addition must not replace even a manually imported batch cell.
      // Check under the same lock as the write; the individual repair CLI can still replace it.
      if (addOnly && current && current.imageUrl !== cell.imageUrl) {
        throw new ImageLocaleConflict('Для ячейки уже записан другой адрес');
      }
      const group = library.filter((row) => row.groupKey === cell.groupKey);
      // Batch import stores the original row under its own group key. Only that row
      // can prove the batch and row encoded by a new language cell's sourceRef.
      const base =
        current ?? group.find((row) => row.source === 'batch' && row.sourceRef === cell.groupKey);
      if (!base || (!current && cell.sourceRef !== `${cell.groupKey}:${cell.locale}`)) {
        throw new ImageLocaleConflict('Связь ячейки с группой не подтверждена');
      }
      if (group.some((row) => row.locale === cell.locale && row.id !== current?.id)) {
        throw new ImageLocaleConflict('Для пары группа/язык уже существует другая ячейка');
      }
      if (library.some((row) => row.imageUrl === cell.imageUrl && row.id !== current?.id)) {
        throw new ImageLocaleConflict('Адрес уже принадлежит другой ячейке');
      }

      const resolve = imageLocaleMembership([...library, cell]);
      const linked = (await readImageLocaleCatalog(tx)).filter((picture) => {
        const { groups } = resolve(picture);
        if (!groups.includes(cell.groupKey)) return false;
        if (groups.length > 1) {
          throw new ImageLocaleConflict(
            `${picture.kind} ${picture.id}: неоднозначное членство (${groups.join(', ')})`
          );
        }
        return true;
      });

      const canReplace = (value: Prisma.JsonValue | undefined) =>
        value == null ||
        (typeof value === 'string' &&
          (!value.trim() || value === cell.imageUrl || value === current?.imageUrl));
      const updates = linked.flatMap((picture) => {
        const original = picture.localizedImages;
        const dictionary =
          original && typeof original === 'object' && !Array.isArray(original) ? original : {};
        const address = dictionary[cell.locale];
        // The dictionary is chosen before the main picture, so a bulk addition would hide a main
        // picture that already has this language.
        const hidesMain =
          addOnly && picture.imageTextLocale === cell.locale && !canReplace(picture.imageUrl);
        // English is also written to the rollback column. Preserve an independent URL there.
        if (
          hidesMain ||
          !canReplace(address) ||
          (cell.locale === 'en' && !canReplace(picture.imageUrlEn))
        ) {
          throw new ImageLocaleConflict(
            `${picture.kind} ${picture.id}: независимая картинка для языка ${cell.locale}`
          );
        }
        if (address === cell.imageUrl) return [];
        return [{ kind: picture.kind, id: picture.id, dictionary }];
      });

      const libraryChanged = current?.imageUrl !== cell.imageUrl;
      if (!current) {
        await tx.emojiLibraryItem.create({
          data: {
            ...cell,
            name: base.name,
            nameEn: base.nameEn,
            tags: base.tags,
            source: 'batch',
          },
        });
      } else if (libraryChanged) {
        await tx.emojiLibraryItem.update({
          where: { id: current.id },
          data: { imageUrl: cell.imageUrl },
        });
      }

      const changed = { product: 0, variant: 0 };
      for (const { kind, id, dictionary } of updates) {
        const data = {
          localizedImages: { ...dictionary, [cell.locale]: cell.imageUrl },
          ...(cell.locale === 'en' ? { imageUrlEn: cell.imageUrl } : {}),
        };
        const where = { id };
        if (kind === 'product') await tx.product.update({ where, data });
        else await tx.productVariant.update({ where, data });
        changed[kind]++;
      }
      return { libraryChanged, changed };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 }
  );
}

export async function auditImageLocaleCells(db: PrismaClient) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const library = await tx.emojiLibraryItem.findMany({
        select: LIBRARY_PICTURE,
        orderBy: { id: 'asc' },
      });
      const resolve = imageLocaleMembership(library);
      const byGroup = new Map<string, Map<string | null, typeof library>>();
      for (const row of library) {
        if (!row.groupKey?.trim()) continue;
        const languages = byGroup.get(row.groupKey) ?? new Map<string | null, typeof library>();
        const locale = row.locale || null;
        const cells = languages.get(locale) ?? [];
        cells.push(row);
        languages.set(locale, cells);
        byGroup.set(row.groupKey, languages);
      }

      const findings = (await readImageLocaleCatalog(tx)).flatMap<AuditFinding>((picture) => {
        const { groups, unconfirmed } = resolve(picture);
        const record = { kind: picture.kind, id: picture.id, name: picture.name };
        const findings = unconfirmed.map<AuditFinding>((actual) => ({
          ...record,
          reason: 'связь не подтверждена',
          actual,
        }));
        if (groups.length > 1) {
          return [...findings, { ...record, reason: 'неоднозначное членство', groups }];
        }
        const group = groups[0];
        const languages = group ? byGroup.get(group) : undefined;
        if (!languages) return findings;

        const localized = localizedImagesOf(picture.localizedImages);
        const bindingFindings = [...languages.entries()].flatMap<AuditFinding>(
          ([locale, cells]) => {
            const mainLocale = locale ?? TEXT_LOCALE_NONE;
            const dictionaryAddress = locale ? localized[locale] : undefined;
            const actual =
              dictionaryAddress ??
              (picture.imageTextLocale === mainLocale ? picture.imageUrl : null);
            const details = {
              ...record,
              group,
              locale,
              actual,
              mainImageUrl: picture.imageUrl,
              mainTextLocale: picture.imageTextLocale ?? null,
            };
            if (cells.length > 1) {
              return [
                {
                  ...details,
                  reason: 'несколько ячеек для пары группа/язык',
                  expected: cells.map(({ imageUrl }) => imageUrl),
                },
              ];
            }
            const expected = cells[0]!.imageUrl;
            if (actual === expected) return [];
            return [
              {
                ...details,
                reason: actual ? 'несовпадающая привязка' : 'пропущенная привязка',
                expected: [expected],
              },
            ];
          }
        );
        return [...findings, ...bindingFindings];
      });
      const unconfirmedAddresses = new Set(
        findings.flatMap((finding) =>
          finding.reason === 'связь не подтверждена' ? [finding.actual] : []
        )
      );
      const unconfirmed = library
        .filter(({ imageUrl }) => unconfirmedAddresses.has(imageUrl))
        .map(({ id, imageUrl, locale, sourceRef }) => ({ id, imageUrl, locale, sourceRef }));
      return { findings, unconfirmed };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15_000 }
  );
}
