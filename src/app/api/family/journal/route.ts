import { FamilyError } from '@/lib/family/errors';
import { familyRoute } from '@/lib/family/http';
import { parseJournalPlace, readFamilyJournal } from '@/lib/family/journal';

// GET /api/family/journal?before= - who did what with the shared lists, the newest first.
export async function GET(request: Request) {
  return familyRoute(request, async (caller) => {
    const value = new URL(request.url).searchParams.get('before');
    const before = value === null ? null : parseJournalPlace(value);
    if (value !== null && !before) throw new FamilyError('INVALID_REQUEST');
    const page = await readFamilyJournal(caller, before);
    if (!page) throw new FamilyError('FAMILY_NOT_FOUND');
    return page;
  });
}
