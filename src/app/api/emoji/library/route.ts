import { NextResponse } from 'next/server';
import { apiText } from '@/lib/api-messages';
import { requireAdmin } from '@/lib/auth-guards';
import { searchEmojiLibrary } from '@/lib/services/emoji-library';
import { logFailure } from '@/lib/log-failure';

export async function GET(request: Request) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof Response) return guard;

    const query = new URL(request.url).searchParams.get('q') ?? '';
    const items = await searchEmojiLibrary(query.slice(0, 100));

    return NextResponse.json({ items });
  } catch (error) {
    logFailure('Error searching emoji library:', error);
    return NextResponse.json(
      { error: await apiText(request, 'searchLibraryFailed') },
      { status: 500 }
    );
  }
}
