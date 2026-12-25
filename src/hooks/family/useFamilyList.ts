'use client';

import { useCallback, useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { FamilyListView } from '@/lib/family/lists';
import { familyKeys } from '@/lib/query-keys';
import { familyRequest, FamilyRequestError } from './family-request';
import { familyRetry, useFamilyErrorText, useFamilyRefusal } from './useFamily';
import { isRefused, refreshUntilRefused } from './useFamilyLists';

type ItemChange =
  | { itemId: string; change: { isPurchased: boolean } | { note: string } }
  | { itemId: string; change: null };

const without = (ids: ReadonlySet<string>, id: string) =>
  new Set([...ids].filter((one) => one !== id));

const listPath = (listId: string) => `/lists/${encodeURIComponent(listId)}`;

/** The read of one family list, for its screen and for the catalogue that adds to it. */
export const familyListQuery = (membership: string | null, listId: string) => ({
  queryKey: familyKeys.list(membership ?? '', listId),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    familyRequest<{ list: FamilyListView }>(listPath(listId), { membership, signal }).then(
      ({ list }) => list
    ),
  enabled: membership !== null,
  staleTime: 0,
  retry: familyRetry,
});

/** One family list on the screen: the read that repeats, and the changes of its items. */
export function useFamilyList(membership: string | null, listId: string) {
  const client = useQueryClient();
  const refuse = useFamilyRefusal();
  const errorText = useFamilyErrorText();
  const read = familyListQuery(membership, listId);
  const { queryKey } = read;
  const changeKey = [...queryKey, 'change'];
  const path = listPath(listId);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());

  const query = useQuery({
    ...read,
    // An answer read before a change of this screen was written would take the change back for a
    // moment; the end of the last change asks anyway.
    refetchInterval: (current) =>
      client.isMutating({ mutationKey: changeKey }) > 0 ? false : refreshUntilRefused(current),
    refetchOnWindowFocus: () => client.isMutating({ mutationKey: changeKey }) === 0,
  });
  useEffect(() => refuse(query.error), [query.error, refuse]);

  const refresh = () => client.invalidateQueries({ queryKey });

  const mutation = useMutation({
    mutationKey: changeKey,
    // One after another, in the order of the presses: the last press decides.
    scope: { id: changeKey.join(':') },
    mutationFn: ({ itemId, change }: ItemChange) =>
      familyRequest(`${path}/items/${encodeURIComponent(itemId)}`, {
        method: change ? 'PUT' : 'DELETE',
        ...(change && { body: change }),
        membership,
      }),
    onMutate: async ({ itemId, change }) => {
      if (!change || 'note' in change) setBusyIds((ids) => new Set(ids).add(itemId));
      await client.cancelQueries({ queryKey });
      // The mark moves at once. A note and a removal wait for the server in their own controls.
      if (change && 'isPurchased' in change) {
        client.setQueryData<FamilyListView>(
          queryKey,
          (list) =>
            list && {
              ...list,
              items: list.items.map((item) =>
                item.id === itemId ? { ...item, isPurchased: change.isPurchased } : item
              ),
            }
        );
      }
    },
    onError: (error) => {
      refuse(error);
      alert(errorText(error));
    },
    onSettled: async (_data, _error, { itemId }) => {
      if (client.isMutating({ mutationKey: changeKey }) === 1) await refresh();
      setBusyIds((ids) => without(ids, itemId));
    },
  });

  const { mutateAsync } = mutation;
  const change = useCallback(
    // The error is already on the screen, and the list was read again.
    (item: ItemChange) =>
      mutateAsync(item).then(
        () => {},
        () => {}
      ),
    [mutateAsync]
  );

  /** Publish, complete and buy again. The caller shows the refusal next to its button. */
  const act = async <T>(action: 'publish' | 'complete' | 'again', body?: object) => {
    try {
      return await familyRequest<T>(`${path}/${action}`, { method: 'POST', body, membership });
    } catch (error) {
      refuse(error);
      // The person has left: whoever chooses again needs the present members.
      if (error instanceof FamilyRequestError && error.code === 'BUYER_NOT_FOUND') {
        await client.invalidateQueries({ queryKey: familyKeys.mine });
      }
      throw error;
    } finally {
      await refresh();
      if (membership) void client.invalidateQueries({ queryKey: familyKeys.lists(membership) });
    }
  };

  return {
    list: query.data,
    error: query.data === undefined ? query.error : null,
    /** The list was here and the server no longer gives it. */
    gone: query.data !== undefined && isRefused(query.error),
    retry: query.refetch,
    togglePurchased: (itemId: string) => {
      const item = client
        .getQueryData<FamilyListView>(queryKey)
        ?.items.find(({ id }) => id === itemId);
      if (item) return change({ itemId, change: { isPurchased: !item.isPurchased } });
    },
    updateNote: (itemId: string, note: string) => change({ itemId, change: { note } }),
    removeItem: (itemId: string) => change({ itemId, change: null }),
    isItemBusy: (itemId: string) => busyIds.has(itemId),
    /** For one buyer, or with null for the whole family. */
    publish: (assigneeId: string | null) => act('publish', { assigneeId }),
    complete: () => act('complete'),
    again: () => act<{ id: string }>('again'),
  };
}

/** Adds products to a family list from the search and from the catalogue. */
export function useAddFamilyItems(membership: string | null, listId: string) {
  const client = useQueryClient();
  const refuse = useFamilyRefusal();
  return async (items: { productId: string; variantId: string | null }[]) => {
    try {
      await familyRequest(`${listPath(listId)}/items`, {
        method: 'POST',
        body: { items },
        membership,
      });
    } catch (error) {
      refuse(error);
      throw error;
    }
    if (membership)
      void client.invalidateQueries({ queryKey: familyKeys.list(membership, listId) });
  };
}
