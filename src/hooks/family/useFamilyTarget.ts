'use client';

import { useMemo } from 'react';
import { useSession } from 'next-auth/react';
import { useFamilySwitch } from '@/providers/FamilySwitch';
import { useFamily } from './useFamily';

export type FamilyTarget = {
  listId: string;
  membership: string | null;
  /** Keeps the target on the way through the catalogue. */
  query: string;
};

/**
 * The family list the catalogue adds to, from `?familyListId=`; null for the personal list. An
 * address of a list the person may not see is still this target: the server refuses it, and nothing
 * goes to a personal list instead, also after the family lists were switched off on an open page.
 */
export function useFamilyTarget(params: { get: (name: string) => string | null }) {
  const listId = params.get('familyListId');
  const { data: session, status } = useSession();
  const { enabled, refused } = useFamilySwitch();
  const { family } = useFamily();
  const allowed =
    (enabled || refused) &&
    (status === 'loading' || (Boolean(session?.user) && !session?.user.isGuest));
  const membership = family?.membership ?? null;
  return useMemo<FamilyTarget | null>(
    () =>
      allowed && listId
        ? { listId, membership, query: `?familyListId=${encodeURIComponent(listId)}` }
        : null,
    [allowed, listId, membership]
  );
}
