import { prisma } from '@/lib/prisma';
import { logFailure } from '@/lib/log-failure';

export type EmojiLibrarySource = 'generated' | 'upload' | 'batch';

export type EmojiLibraryInput = {
  imageUrl: string;
  name: string;
  nameEn?: string | null;
  tags?: string[];
  source: EmojiLibrarySource;
  sourceRef?: string | null;
  // null: no text on the picture; 'ru' / 'en': packaging text in that language.
  locale?: string | null;
  groupKey?: string | null;
};

const SEARCH_LIMIT = 48;

function normalizeTags(tags: string[] = []) {
  return [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
}

// Keeps a stored picture in the library. Failing to record never fails the upload that produced
// the picture: the file is already stored and the caller still gets its URL.
export async function recordEmojiLibraryItem(input: EmojiLibraryInput) {
  const data = {
    name: input.name.trim(),
    nameEn: input.nameEn?.trim() || null,
    tags: normalizeTags(input.tags),
    source: input.source,
    sourceRef: input.sourceRef ?? null,
    locale: input.locale ?? null,
    groupKey: input.groupKey ?? null,
  };

  try {
    return await prisma.emojiLibraryItem.upsert({
      where: { imageUrl: input.imageUrl },
      create: { imageUrl: input.imageUrl, ...data },
      update: data,
    });
  } catch (error) {
    logFailure('Failed to record emoji library item:', error);
    return null;
  }
}

const LIBRARY_ITEM_SELECT = {
  id: true,
  name: true,
  nameEn: true,
  tags: true,
  imageUrl: true,
  source: true,
  locale: true,
  groupKey: true,
} as const;

// Matching pictures plus the other language of every matched pair, so the result limit never
// splits a Russian picture from its English version.
export async function searchEmojiLibrary(query: string, limit = SEARCH_LIMIT) {
  const q = query.trim();
  const matches = await prisma.emojiLibraryItem.findMany({
    where: q
      ? {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { nameEn: { contains: q, mode: 'insensitive' } },
            { tags: { has: q.toLowerCase() } },
          ],
        }
      : undefined,
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(limit, 1), SEARCH_LIMIT),
    select: LIBRARY_ITEM_SELECT,
  });

  const groupKeys = [...new Set(matches.map((item) => item.groupKey).filter(Boolean))] as string[];
  if (groupKeys.length === 0) return matches;
  const siblings = await prisma.emojiLibraryItem.findMany({
    where: { groupKey: { in: groupKeys }, id: { notIn: matches.map((item) => item.id) } },
    select: LIBRARY_ITEM_SELECT,
  });
  return [...matches, ...siblings];
}
