'use client';

import { useState } from 'react';
import { useQueryClient, type QueryKey, type UseQueryResult } from '@tanstack/react-query';

/** What a screen may say: `ready` includes "empty", so it needs an answer that is still current. */
export type QueryView = 'loading' | 'failed' | 'ready';

/**
 * Tells a screen whether its data can be shown, and first of all whether it may say "empty".
 *
 * Rows are shown as soon as there are some, also while they are refreshed or when a refresh
 * fails. An empty answer is a claim that needs a proof: one that was marked as outdated before
 * this screen showed it (a product was added elsewhere) is unknown until the server answers.
 * Once the screen has truthfully said "empty", a background refresh does not take it back.
 *
 * `ownWrite`: the cached answer was emptied by a confirmed write of this very screen, which marks
 * it as outdated at the same moment only to read it once more.
 */
export function useQueryView(
  query: UseQueryResult<unknown>,
  queryKey: QueryKey,
  { empty, ownWrite = false }: { empty: boolean; ownWrite?: boolean }
): QueryView {
  const client = useQueryClient();
  const { data, dataUpdatedAt, fetchStatus, isStale, status } = query;
  // The time of the last answer this screen has shown as current.
  const [confirmedAt, setConfirmedAt] = useState<number | null>(null);

  const invalidated = isStale && Boolean(client.getQueryState(queryKey)?.isInvalidated);
  // Time 0 marks data borrowed from another query. A failed refresh marks the data as invalid
  // too, so only a successful state can confirm.
  const current = status === 'success' && dataUpdatedAt > 0 && (!invalidated || ownWrite);
  if (current && confirmedAt !== dataUpdatedAt) setConfirmedAt(dataUpdatedAt);

  if (data !== undefined && (!empty || current || (confirmedAt && confirmedAt === dataUpdatedAt))) {
    return 'ready';
  }
  // `paused` is a request that waits for the network.
  const failed = fetchStatus === 'paused' || (status === 'error' && fetchStatus === 'idle');
  return failed ? 'failed' : 'loading';
}
