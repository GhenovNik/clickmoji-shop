import { NextResponse } from 'next/server';
import { getRequestLocale, getServerTranslator } from '@/lib/auth-security';
import { additionTo } from '@/lib/import-lines';
import { mergeNotes } from '@/lib/product-name';
import {
  beginImportWrite,
  earlierImportWrite,
  finishImportWrite,
} from '@/lib/services/import-request-store';
import { IMPORT_WRITE_LIMITS, type ImportTarget } from '@/lib/services/import-target';
import { offerPendingEmoji } from '@/lib/services/pending-emoji';
import {
  familyTransaction,
  pinnedTo,
  requireFamily,
  requireList,
  requireOpenList,
  requireVisibleList,
  type FamilyCaller,
} from './access';
import { FamilyError } from './errors';
import {
  FAMILY_NOTE_MAX_LENGTH,
  insertFamilyItems,
  parseFamilyNote,
  type NewFamilyItem,
} from './lists';
import { createFamilyProduct } from './products';
import { isStorableText } from './text';

/**
 * An import into a family list (AGE-2097, FR-14). The family is that of the list; a request names
 * none. A step belongs to one membership: `joinedAt` is in its key, so who leaves and joins again
 * gets a refusal for an old step and not its answer.
 *
 * A list that was completed takes nothing more, but what a step had added before stays an answer.
 */
export async function familyImportTarget(
  request: Request,
  asked: FamilyCaller,
  listId: string
): Promise<ImportTarget> {
  const membership = await requireVisibleList(asked, listId);
  const { familyId, joinedAt } = membership;
  const caller = pinnedTo(asked.userId, membership);
  const check = async () => void (await requireOpenList(caller, listId));
  const checkShown = async () => void (await requireVisibleList(caller, listId));
  return {
    scope: { familyId },
    key: ['family-import', familyId, listId, joinedAt.getTime()],
    // A note of a family list has a limit. The longest note of a line is the one that keeps the
    // whole line; it is refused before the search and the AI and not in the middle of the write.
    refuseInput: (text, tasks) => {
      if (!isStorableText(text)) throw new FamilyError('INVALID_REQUEST');
      const longest = tasks.map(
        ({ line, choice }) => mergeNotes(line.whole, additionTo(line, choice?.note)) ?? ''
      );
      if (longest.every((note) => note.length <= FAMILY_NOTE_MAX_LENGTH)) return null;
      const t = getServerTranslator(getRequestLocale(request));
      return NextResponse.json(
        { error: t('family.import.lineTooLong', { max: FAMILY_NOTE_MAX_LENGTH }) },
        { status: 400 }
      );
    },
    // `listId` was seen a moment ago. A list that takes nothing more is refused before the search.
    enter: async (repeated) => (repeated ? undefined : check()),
    check,
    checkShown,
    // Completing, leaving and a removal take the same locks, so each is before the save or after it.
    saveWhileOpen: (save) =>
      familyTransaction(async (tx) => {
        const access = await requireFamily(tx, caller);
        const list = await requireList(tx, access, listId);
        if (list.completedAt) throw new FamilyError('LIST_COMPLETED');
        return save(tx);
      }),
    write: (step, fill) =>
      familyTransaction(async (tx) => {
        const access = await requireFamily(tx, caller);
        const list = await requireList(tx, access, listId);
        if (!(await beginImportWrite(tx, step))) return earlierImportWrite(tx, step);
        if (list.completedAt) throw new FamilyError('LIST_COMPLETED');
        const items: NewFamilyItem[] = [];
        const written = await fill({
          tx,
          // The lock of the family already lets one member after another create.
          beforeCreation: async () => {},
          create: (draft) => createFamilyProduct(tx, access, draft),
          add: async ({ note, ...item }) => {
            const parsed = parseFamilyNote(note);
            if (!parsed) throw new FamilyError('INVALID_REQUEST');
            items.push({ ...item, note: parsed.note });
          },
        });
        if (items.length > 0) await insertFamilyItems(tx, access, list, items);
        return finishImportWrite(tx, step, written);
      }, IMPORT_WRITE_LIMITS),
    offerPictures: (productIds) =>
      offerPendingEmoji(caller.userId, productIds, undefined, caller.membership),
  };
}
