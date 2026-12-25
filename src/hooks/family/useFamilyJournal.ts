'use client';

import { useEffect } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import type { FamilyJournalPage } from '@/lib/family/journal';
import { familyKeys } from '@/lib/query-keys';
import { familyRequest } from './family-request';
import { FAMILY_REFRESH_MS, familyRetry, useFamilyErrorText, useFamilyRefusal } from './useFamily';
import { isRefused } from './useFamilyLists';

/** The journal of the family, the newest first; older pages only when the person asks for them. */
export function useFamilyJournal(membership: string) {
  const refuse = useFamilyRefusal();
  const errorText = useFamilyErrorText();
  const query = useInfiniteQuery({
    queryKey: familyKeys.journal(membership),
    queryFn: ({ pageParam, signal }) =>
      familyRequest<FamilyJournalPage>(
        `/journal${pageParam === null ? '' : `?${new URLSearchParams({ before: pageParam })}`}`,
        { membership, signal }
      ),
    initialPageParam: null as string | null,
    getNextPageParam: ({ older }) => older,
    staleTime: 0,
    retry: familyRetry,
    // A refresh reads every open page again, one after another, so that each begins where the one
    // before it ends. The pause grows with them: on average one request in five seconds.
    refetchInterval: ({ state }) =>
      isRefused(state.error) ? false : FAMILY_REFRESH_MS * (state.data?.pages.length ?? 1),
    refetchOnWindowFocus: true,
  });
  useEffect(() => refuse(query.error), [query.error, refuse]);

  const { data, dataUpdatedAt, hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  return {
    entries: data?.pages.flatMap(({ entries }) => entries),
    /** When the shown answer came: "today" is the day of that moment. */
    readAt: dataUpdatedAt,
    failed: data === undefined && query.isError,
    retry: query.refetch,
    hasOlder: hasNextPage,
    loadingOlder: isFetchingNextPage,
    olderError: query.isFetchNextPageError && !isFetchingNextPage ? errorText(query.error) : null,
    loadOlder: fetchNextPage,
  };
}
