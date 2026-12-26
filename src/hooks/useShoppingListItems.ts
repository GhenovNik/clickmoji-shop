'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  notifyManager,
  QueryObserver,
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useQueryView } from '@/hooks/useQueryView';
import { queryKeys } from '@/lib/query-keys';
import { getInFlightListPromises } from '@/lib/refresh-query-cache';
import { useCompleteList } from '@/hooks/useListMutations';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';

export type Item = {
  id: string;
  isPurchased: boolean;
  note?: string | null;
  product: {
    id: string;
    name: string;
    nameEn?: string | null;
    nameEs?: string | null;
    isCustom: boolean;
    imageUrl: string | null;
    imageTextLocale?: string | null;
    localizedImages?: unknown;
    category: {
      name: string;
      nameEn?: string | null;
      nameEs?: string | null;
      emoji: string;
      order: number;
      imageUrl?: string | null;
      isCustom?: boolean;
    };
  };
  variant?: {
    id: string;
    name: string;
    nameEn: string | null;
    nameEs?: string | null;
    imageUrl: string | null;
    imageTextLocale?: string | null;
    localizedImages?: unknown;
  } | null;
};

export type ListData = {
  id: string;
  name: string;
  items: Item[];
};

// API functions
const fetchListAPI = async (listId: string): Promise<ListData> => {
  const response = await fetch(`/api/lists/${listId}`);
  if (!response.ok) throw new Error('Failed to fetch list');
  const data = (await response.json()) as Partial<ListData> | null;
  // A full list snapshot can prove row absence only for the requested list, with valid row IDs.
  if (
    data?.id !== listId ||
    typeof data.name !== 'string' ||
    !Array.isArray(data.items) ||
    data.items.some(
      (row) => typeof row?.id !== 'string' || !row.id || typeof row.isPurchased !== 'boolean'
    ) ||
    new Set(data.items.map((row) => row.id)).size !== data.items.length
  ) {
    throw new Error('Invalid list response');
  }
  return data as ListData;
};

const updateNoteAPI = async ({
  listId,
  itemId,
  note,
}: {
  listId: string;
  itemId: string;
  note: string;
}) => {
  const response = await fetch(`/api/lists/${listId}/items/${itemId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note }),
  });
  if (!response.ok) throw new Error('Failed to update note');
  return response.json();
};

// 404 means the row is already gone on the server; any 2xx is an ACK without a body, so a
// committed delete is never reported as a failure because its body did not parse.
const removeItemAPI = async ({ listId, itemId }: { listId: string; itemId: string }) => {
  const response = await fetch(`/api/lists/${listId}/items/${itemId}`, {
    method: 'DELETE',
  });
  if (response.status === 404) {
    return { success: true };
  }
  if (!response.ok) throw new Error('Failed to remove item');
  return { success: true };
};

type ListLockSnapshot = {
  busyIds: ReadonlySet<string>;
  purchaseIds: ReadonlySet<string>;
  isCompleting: boolean;
};

type ListLockState = {
  lockedIds: Set<string>;
  purchaseCounts: Map<string, number>;
  completing: boolean;
  snapshot: ListLockSnapshot;
  listeners: Set<() => void>;
};

const EMPTY_LOCK_SNAPSHOT: ListLockSnapshot = {
  busyIds: new Set(),
  purchaseIds: new Set(),
  isCompleting: false,
};

// In-app navigation shares the root QueryClient, so row and Complete locks live per
// (QueryClient, listId) rather than per hook mount.
const listLocksByClient = new WeakMap<QueryClient, Map<string, ListLockState>>();

function getListLockState(queryClient: QueryClient, listId: string): ListLockState {
  let byList = listLocksByClient.get(queryClient);
  if (!byList) {
    byList = new Map();
    listLocksByClient.set(queryClient, byList);
  }
  let state = byList.get(listId);
  if (!state) {
    state = {
      lockedIds: new Set(),
      purchaseCounts: new Map(),
      completing: false,
      snapshot: EMPTY_LOCK_SNAPSHOT,
      listeners: new Set(),
    };
    byList.set(listId, state);
  }
  return state;
}

// Busy state is published through the query client's scheduler, the same path its own cache
// notifications take, so a lock taken outside a render commit does not update React directly.
function publishListLock(state: ListLockState) {
  state.snapshot = {
    busyIds: new Set(state.lockedIds),
    purchaseIds: new Set(state.purchaseCounts.keys()),
    isCompleting: state.completing,
  };
  notifyManager.schedule(() => {
    for (const listener of state.listeners) {
      listener();
    }
  });
}

function lockRows(state: ListLockState, itemIds: readonly string[]): boolean {
  if (
    state.completing ||
    itemIds.length === 0 ||
    itemIds.some((itemId) => state.lockedIds.has(itemId))
  ) {
    return false;
  }
  for (const itemId of itemIds) state.lockedIds.add(itemId);
  publishListLock(state);
  return true;
}

function unlockRows(state: ListLockState, itemIds: readonly string[]) {
  for (const itemId of itemIds) state.lockedIds.delete(itemId);
  publishListLock(state);
}

/** `stayAfterComplete`: a completed purchase leaves the person on the emptied list. */
export function useShoppingListItems(
  listId: string,
  enabled = true,
  { stayAfterComplete = false } = {}
) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const t = useTranslations('lists');
  const queryKey = queryKeys.list(listId);
  const intentStore = purchaseIntentStore(queryClient);
  const ownsSession = intentStore.sessionOwner();
  useEffect(() => {
    intentStore.activate();
  }, [intentStore]);
  const fetchWithIntent = async () => {
    if (!ownsSession() || !intentStore.sessionVerified) throw new Error('Session is not verified');
    const read = intentStore.beginRead(listId);
    return intentStore.tagRead(await fetchListAPI(listId), read);
  };

  // Query for fetching list
  const query = useQuery({
    queryKey,
    queryFn: fetchWithIntent,
    structuralSharing: (old, data) =>
      intentStore.applyRead(old as ListData | undefined, data as ListData),
    enabled: enabled && !!listId,
  });

  const list = query.data ?? null;
  const fetchListItems = query.refetch;
  const items = list?.items || [];
  const completeMutation = useCompleteList();
  // The list whose purchase was completed here, until it gets items again.
  const [finishedListId, setFinishedListId] = useState<string | null>(null);

  const lockState = getListLockState(queryClient, listId);
  const subscribeLock = useCallback(
    (listener: () => void) => {
      lockState.listeners.add(listener);
      return () => {
        lockState.listeners.delete(listener);
      };
    },
    [lockState]
  );
  const getLockSnapshot = useCallback(() => lockState.snapshot, [lockState]);
  const { busyIds, purchaseIds, isCompleting } = useSyncExternalStore(
    subscribeLock,
    getLockSnapshot,
    () => EMPTY_LOCK_SNAPSHOT
  );
  // Removing the last item empties the list and reads it again while its row is still locked.
  const rowsView = useQueryView(query, queryKey, {
    empty: items.length === 0,
    ownWrite: busyIds.size > 0 || (stayAfterComplete && isCompleting),
  });

  // The page can open with rows that a write elsewhere has marked as outdated (products added on a
  // category page). They are not shown as the present list until the first answer; if that fails or
  // there is no network, they are better than nothing. This ends once per opening, so later no
  // refresh and no write takes visible rows away. A locked row means that the mark comes from a
  // write of this page that is still running, and its rows stay.
  const openingNow = () => ({
    listId,
    outdated:
      busyIds.size === 0 &&
      !isCompleting &&
      Boolean(queryClient.getQueryState(queryKey)?.isInvalidated),
  });
  const [opening, setOpening] = useState(openingNow);
  if (opening.listId !== listId) setOpening(openingNow());
  // Before the session is known the request has not started, so there is nothing to conclude yet.
  const answerPending = !enabled || (query.fetchStatus === 'fetching' && query.failureCount === 0);
  if (opening.listId === listId && opening.outdated && !answerPending) {
    setOpening({ listId, outdated: false });
  }
  const listView = opening.outdated && answerPending ? 'loading' : rowsView;

  const updateCachedItems = (updater: (prev: Item[]) => Item[]) => {
    queryClient.setQueryData<ListData>(queryKey, (old) =>
      old ? { ...old, items: updater(old.items) } : old
    );
  };

  useEffect(() => {
    // The cache and not the rendered rows: it is emptied before the purchase is marked as finished.
    if (
      items.length > 0 &&
      queryClient.getQueryData<ListData>(queryKeys.list(listId))?.items.length
    )
      setFinishedListId(null);
  }, [items.length, listId, queryClient]);

  // Settle any live list read (fetching or paused) without cancelling it, then patch any
  // server-ACKed changes onto the current cache before the follow-up GET runs — even if an older
  // read already finished and went idle before entry.
  const settleExistingRead = async () => {
    const inFlight = getInFlightListPromises(queryClient, queryKey, true);
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
    }
  };

  // Required server read after a failed cycle.
  const readListRequired = async (
    applyConfirmed?: () => void,
    owns: () => boolean = ownsSession
  ): Promise<{ ok: true } | { ok: false; error: unknown }> => {
    const canRead = () => owns() && intentStore.sessionVerified;
    if (!canRead()) await intentStore.waitForSession(owns);
    if (!canRead()) return { ok: true };
    // Keep a disabled observer subscribed for the duration of the required read so unmounting the
    // page cannot drop observer count to zero and cancel TanStack Query retries.
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: fetchWithIntent,
      structuralSharing: (old, data) =>
        intentStore.applyRead(old as ListData | undefined, data as ListData),
      enabled: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      await settleExistingRead();
      if (!canRead()) await intentStore.waitForSession(owns);
      if (!canRead()) return { ok: true };
      applyConfirmed?.();
      await queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
      if (!canRead()) await intentStore.waitForSession(owns);
      if (!canRead()) return { ok: true };
      await queryClient.fetchQuery({
        queryKey,
        queryFn: fetchWithIntent,
        structuralSharing: (old, data) =>
          intentStore.applyRead(old as ListData | undefined, data as ListData),
        staleTime: 0,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    } finally {
      unsubscribe();
    }
  };

  // Ordinary refresh after a committed write. Never cancels a running read.
  const refreshAfterWrite = async (applyConfirmed?: () => void) => {
    if (!ownsSession()) return;
    await settleExistingRead();
    if (!intentStore.sessionVerified) await intentStore.waitForSession(ownsSession);
    if (!ownsSession() || !intentStore.sessionVerified) return;
    applyConfirmed?.();
    await queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
  };

  // One message and one log per failed cycle; the message names what the user now sees.
  const reportFailedCycle = async (cause: unknown, applyConfirmed?: () => void) => {
    const reload = await readListRequired(applyConfirmed);
    if (!ownsSession() || !intentStore.sessionVerified) return;
    console.error('List item action failed:', {
      cause,
      reloadError: reload.ok ? null : reload.error,
    });
    alert(t(reload.ok ? 'listItems.rowFailed' : 'listItems.reloadFailed'));
  };

  const runRowAction = async (itemIds: string[], action: () => Promise<void>) => {
    const lock = lockState;
    if (!lockRows(lock, itemIds)) return;
    try {
      await action();
    } catch (error) {
      await reportFailedCycle(error);
    } finally {
      unlockRows(lock, itemIds);
    }
  };

  // Mutation for toggling purchased status with optimistic updates. No snapshot is kept:
  // Permanent failures roll back; exhausted retryable intents remain optimistic.
  const toggleMutation = useMutation({
    mutationFn: ({ dispatch }: { dispatch: () => Promise<Response> }) => dispatch(),
    // The intent store gates dispatch on connectivity inside the mutation, so cancellation can
    // settle the mutation even while offline. TanStack's own paused mutations cannot be cancelled.
    networkMode: 'always',
    retry: false,
  });

  // Wrapper functions to maintain API compatibility. They settle after the row's cycle and
  // never reject: a failed cycle is reported here, once.
  const togglePurchased = async (itemId: string) => {
    const count = lockState.purchaseCounts.get(itemId) ?? 0;
    if (lockState.completing || (!count && !lockRows(lockState, [itemId]))) return;
    lockState.purchaseCounts.set(itemId, count + 1);
    publishListLock(lockState);
    try {
      const settlement = await intentStore.toggle(
        listId,
        itemId,
        (dispatch) => toggleMutation.mutateAsync({ dispatch }),
        async (error, owns) => {
          const reload = await readListRequired(undefined, owns);
          if (!owns() || !intentStore.sessionVerified) return;
          console.error('List item action failed:', {
            cause: error,
            reloadError: reload.ok ? null : reload.error,
          });
          alert(t(reload.ok ? 'listItems.rowFailed' : 'listItems.reloadFailed'));
        },
        async (owns) => {
          await readListRequired(undefined, owns);
        },
        () => {
          if (!lockRows(lockState, [itemId])) return undefined;
          lockState.purchaseCounts.set(itemId, 1);
          publishListLock(lockState);
          return () => {
            const remaining = (lockState.purchaseCounts.get(itemId) ?? 1) - 1;
            if (remaining) lockState.purchaseCounts.set(itemId, remaining);
            else {
              lockState.purchaseCounts.delete(itemId);
              unlockRows(lockState, [itemId]);
            }
          };
        },
        (callback) => {
          lockState.listeners.add(callback);
          return () => lockState.listeners.delete(callback);
        }
      );
      if (settlement === 'ack') {
        await refreshAfterWrite(() => {
          updateCachedItems((items) => items.map((item) => intentStore.overlay(listId, item)));
        });
      }
    } catch (error) {
      if (!(error as { reported?: boolean })?.reported) await reportFailedCycle(error);
    } finally {
      const remaining = (lockState.purchaseCounts.get(itemId) ?? 1) - 1;
      if (remaining) lockState.purchaseCounts.set(itemId, remaining);
      else {
        lockState.purchaseCounts.delete(itemId);
        unlockRows(lockState, [itemId]);
      }
    }
  };

  const removeItem = async (itemId: string) => {
    const applyRemoval = () => updateCachedItems((prev) => prev.filter((i) => i.id !== itemId));
    await runRowAction([itemId], async () => {
      await removeItemAPI({ listId, itemId });
      applyRemoval();
      await refreshAfterWrite(applyRemoval);
    });
  };

  const updateNote = async (itemId: string, note: string) => {
    const applyNote = () =>
      updateCachedItems((prev) => prev.map((i) => (i.id === itemId ? { ...i, note } : i)));
    await runRowAction([itemId], async () => {
      await updateNoteAPI({ listId, itemId, note });
      applyNote();
      await refreshAfterWrite(applyNote);
    });
  };

  const clearAll = async () => {
    const itemIds = items.map((item) => item.id);
    const lock = lockState;
    if (!lockRows(lock, itemIds)) return;
    const confirmedRemoved = new Set<string>();
    const applyConfirmedRemovals = () => {
      if (confirmedRemoved.size === 0) return;
      updateCachedItems((prev) => prev.filter((i) => !confirmedRemoved.has(i.id)));
    };
    try {
      if (!confirm(t('listItems.clearConfirm'))) return;
      try {
        // Sequential on purpose: the first failure stops the batch, so later rows are not sent.
        for (const itemId of itemIds) {
          await removeItemAPI({ listId, itemId });
          confirmedRemoved.add(itemId);
          applyConfirmedRemovals();
        }
      } catch (error) {
        await reportFailedCycle(error, applyConfirmedRemovals);
        return;
      }
      await refreshAfterWrite(applyConfirmedRemovals);
    } finally {
      unlockRows(lock, itemIds);
    }
  };

  const completeList = async () => {
    // Whole-cycle guard: keeps the empty-list guard, blocks row/batch/repeat Complete (including
    // rows arriving mid-flight) and refuses to start while any row or batch lock is held.
    const lock = lockState;
    const currentItems = queryClient.getQueryData<ListData>(queryKey)?.items ?? [];
    if (
      currentItems.length === 0 ||
      lock.completing ||
      lock.lockedIds.size > 0 ||
      intentStore.hasUnacknowledgedIntents(listId)
    )
      return;
    lock.completing = true;
    publishListLock(lock);

    try {
      await completeMutation.mutateAsync(listId);
      if (!stayAfterComplete) {
        router.push('/history');
        return;
      }
      // The answer confirms that the list is empty. The lock stays until the server has said it too.
      const applyCompletion = () => updateCachedItems(() => []);
      applyCompletion();
      setFinishedListId(listId);
      // A failed read is on the screen with its own retry; the purchase itself is completed.
      await refreshAfterWrite(applyCompletion).catch((error) =>
        console.error('Error reading the completed list:', error)
      );
    } catch (error) {
      console.error('Error completing list:', error);
      alert(t('listItems.completeFailed'));
    } finally {
      lock.completing = false;
      publishListLock(lock);
    }
  };

  return {
    list,
    items,
    view: listView,
    retry: fetchListItems,
    togglePurchased,
    removeItem,
    updateNote,
    clearAll,
    completeList,
    isItemBusy: (itemId: string) => isCompleting || busyIds.has(itemId),
    isPurchaseDisabled: (itemId: string) =>
      isCompleting || (busyIds.has(itemId) && !purchaseIds.has(itemId)),
    isListBusy: isCompleting || busyIds.size > 0,
    purchaseFinished: finishedListId === listId && items.length === 0,
    isCompleteDisabled:
      isCompleting || busyIds.size > 0 || intentStore.hasUnacknowledgedIntents(listId),
  };
}
