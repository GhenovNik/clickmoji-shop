'use client';

import { useEffect, useState } from 'react';
import {
  hashKey,
  notifyManager,
  useQueryClient,
  type QueryKey,
  type UseQueryResult,
} from '@tanstack/react-query';

/** What a screen may say: `ready` includes "empty", so it needs an answer that is still current. */
export type QueryView = 'loading' | 'failed' | 'ready';

/**
 * Tells a screen whether its data can be shown, and first of all whether it may say "empty".
 *
 * Rows are shown as soon as there are some, also while they are refreshed or when a refresh
 * fails. An empty answer is a claim that needs a proof: once the data is marked as outdated (a
 * product was added elsewhere), "empty" is unknown until the server answers, no matter whether
 * this screen has said it before. An ordinary background refresh (focus, age, reconnection) marks
 * nothing, so neither it nor its failure takes a truthful "empty" back.
 *
 * `ownWrite`: a confirmed write of this very screen is running. It changes the cached answer and
 * marks it as outdated at the same moment only to read it once more.
 */
export function useQueryView(
  query: UseQueryResult<unknown>,
  queryKey: QueryKey,
  { empty, ownWrite = false }: { empty: boolean; ownWrite?: boolean }
): QueryView {
  const client = useQueryClient();
  const { data, dataUpdatedAt, fetchStatus, status } = query;
  const key = hashKey(queryKey);
  // The key on the screen, if its answer has been seen as current and nobody has marked it as
  // outdated since. Only the key on the screen is watched, so another key ends the confirmation.
  const [confirmed, setConfirmed] = useState<string | null>(null);

  // The mark itself is an event: the state cannot tell it from a failed refresh, which sets
  // `isInvalidated` too. Data that has the flag already gets no second mark, only a request; a
  // request for it is therefore taken for a mark, also when it is one more ordinary refresh.
  useEffect(() => {
    if (ownWrite) return;
    return client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.query.queryHash !== key) return;
      const { type } = event.action;
      if (type === 'invalidate' || (type === 'fetch' && event.query.state.isInvalidated)) {
        // Together with the updates of the query itself.
        notifyManager.schedule(() => setConfirmed(null));
      }
    });
  }, [client, key, ownWrite]);

  // Not `isStale`: it is false for a query that is switched off, whatever happened to its data.
  const invalidated = Boolean(client.getQueryState(queryKey)?.isInvalidated);
  // Time 0 marks data borrowed from another query. A failed refresh keeps the data but does not
  // prove it, so only a successful state can confirm.
  const current = status === 'success' && dataUpdatedAt > 0 && (!invalidated || ownWrite);
  const proven = current || confirmed === key;
  const next = proven ? key : null;
  if (confirmed !== next) setConfirmed(next);

  if (data !== undefined && (!empty || proven)) return 'ready';
  // `paused` is a request that waits for the network.
  const failed = fetchStatus === 'paused' || (status === 'error' && fetchStatus === 'idle');
  return failed ? 'failed' : 'loading';
}
