'use client';

import { useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { FAMILY_ERROR_TEXT, type FamilyErrorCode } from '@/lib/family/errors';
import { useFamilySwitch } from '@/providers/FamilySwitch';
import { FamilyRequestError } from './family-request';
import { useFamily, useFamilyRefusal } from './useFamily';
import { familyListQuery } from './useFamilyList';

const PARAMETER = 'familyListId';

export type FamilyTarget = {
  /** Empty when the address names no single list; then nothing can be added. */
  listId: string;
  membership: string | null;
  /** Keeps the target on the way through the catalogue, exactly as the address names it. */
  query: string;
  /** Why nothing can be added, as a key of `family.errors`; null while no reason is known. */
  refusal: (typeof FAMILY_ERROR_TEXT)[FamilyErrorCode] | null;
  /** Whether a press may send anything; it never sends anything to a personal list. */
  canAdd: boolean;
};

/**
 * The family list the catalogue adds to, from `?familyListId=`. The parameter alone makes the target
 * a family one; whether it can be used is a second question with an answer of its own. Null, and so
 * the personal list, only for an address without the parameter.
 */
export function useFamilyTarget(params: {
  getAll: (name: string) => string[];
}): FamilyTarget | null {
  const values = params.getAll(PARAMETER);
  const named = values.length > 0;
  const query = `?${new URLSearchParams(values.map((value) => [PARAMETER, value]))}`;
  const listId = values.length === 1 && /^[\w-]+$/.test(values[0]) ? values[0] : '';

  const { data: session, status } = useSession();
  const { enabled, refused } = useFamilySwitch();
  const { allowed, family } = useFamily();
  const membership = family?.membership ?? null;
  const read = familyListQuery(membership, listId);
  const list = useQuery({ ...read, enabled: read.enabled && allowed && listId !== '' });
  const refuse = useFamilyRefusal();
  useEffect(() => refuse(list.error), [list.error, refuse]);

  const code = list.error instanceof FamilyRequestError ? list.error.code : 'FAMILY_FAILED';
  let refusal: FamilyTarget['refusal'] = null;
  if (!enabled) refusal = 'off';
  else if (!listId) refusal = 'notFound';
  else if (status === 'unauthenticated' || session?.user.isGuest) refusal = 'guest';
  else if (family === null) refusal = 'notFound';
  // No readable answer is no refusal: the server decides when the products are sent.
  else if (code !== 'FAMILY_FAILED') refusal = FAMILY_ERROR_TEXT[code];
  else if (list.data?.state === 'completed') refusal = 'listCompleted';
  // A page that was open when the family lists were switched off may try again: they may be back.
  const canAdd = refusal === null || (refused && listId !== '');

  return useMemo(
    () => (named ? { listId, membership, query, refusal, canAdd } : null),
    [canAdd, listId, membership, named, query, refusal]
  );
}
