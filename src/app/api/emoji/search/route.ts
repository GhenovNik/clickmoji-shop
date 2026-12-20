import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { getRequestLocale } from '@/lib/auth-security';
import Fuse from 'fuse.js';
import enData from 'emojibase-data/en/data.json';
import ruData from 'emojibase-data/ru/data.json';

type EmojiEntry = {
  emoji: string;
  label: string;
  labelEn?: string;
  group?: number;
  tags: string[];
  shortcodes: string[];
  hexcode: string;
};

// Build combined RU/EN dataset once per module load. The hexcode index keeps this linear:
// a per-entry Array.find over ~1,900 entries cost ~32 ms on every cold start.
const enByHexcode = new Map((enData as EmojiEntry[]).map((item) => [item.hexcode, item]));
const dataset: EmojiEntry[] = (ruData as EmojiEntry[])
  .map((ruItem) => {
    const enItem = enByHexcode.get(ruItem.hexcode) || ({} as Partial<EmojiEntry>);
    return {
      emoji: ruItem.emoji,
      label: ruItem.label || enItem.label || '',
      // The search runs over both labels, the answer shows the one of the request language.
      labelEn: enItem.label || ruItem.label || '',
      group: ruItem.group ?? enItem.group,
      tags: ruItem.tags || enItem.tags || [],
      shortcodes: ruItem.shortcodes || enItem.shortcodes || [],
      hexcode: ruItem.hexcode,
    };
  })
  .filter((item) => !!item.emoji && !!item.label);

const fuse = new Fuse(dataset, {
  keys: [
    { name: 'label', weight: 0.6 },
    { name: 'labelEn', weight: 0.6 },
    { name: 'tags', weight: 0.25 },
    { name: 'shortcodes', weight: 0.15 },
  ],
  threshold: 0.35,
  ignoreLocation: true,
});

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const query = searchParams.get('q')?.trim();

    if (!query) {
      return NextResponse.json({ error: await apiText(request, 'queryRequired') }, { status: 400 });
    }

    const locale = getRequestLocale(request);
    const results = fuse.search(query.toLowerCase(), { limit: 5 }).map(({ item }) => ({
      emoji: item.emoji,
      label: locale === 'en' ? item.labelEn || item.label : item.label,
      group: item.group,
      shortcodes: item.shortcodes,
      // twemojiUrl could be added here if needed using item.hexcode
    }));

    return NextResponse.json({
      query,
      results,
      count: results.length,
    });
  } catch (error) {
    console.error('Error searching emoji:', error);
    return NextResponse.json(
      { error: await apiText(request, 'searchEmojiFailed') },
      { status: 500 }
    );
  }
}
