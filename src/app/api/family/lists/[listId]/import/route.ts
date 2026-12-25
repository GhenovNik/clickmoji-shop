import { markLocalizedApiError } from '@/lib/api-error-source';
import { familyRoute } from '@/lib/family/http';
import { familyImportTarget } from '@/lib/family/import';
import { answerListImport } from '@/lib/services/import-list-request';

export const maxDuration = 60;

// POST /api/family/lists/[listId]/import - one press of the import window for a family list, by the
// steps and with the body of POST /api/lists/import-text; a `listId` in the body says nothing.
// Marked as there: the window tells an answer of this handler from one of a gateway.
export async function POST(request: Request, { params }: { params: Promise<{ listId: string }> }) {
  return markLocalizedApiError(
    await familyRoute(request, async (caller, user) => {
      const target = await familyImportTarget(request, caller, (await params).listId);
      return answerListImport(
        request,
        async () => user,
        () => target
      );
    })
  );
}
