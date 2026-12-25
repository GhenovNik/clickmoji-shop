'use client';

import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { FamilyListSummary } from '@/lib/family/lists';
import { familyKeys } from '@/lib/query-keys';
import { familyRequest, FamilyRequestError } from './family-request';
import { FAMILY_REFRESH_MS, familyRetry, useFamilyRefusal } from './useFamily';

/** The server understood the request and refused it; asking again would change nothing. */
export const isRefused = (error: Error | null) =>
  error instanceof FamilyRequestError && error.code !== 'FAMILY_FAILED';

/** Asks again every few seconds while the page is visible, until the server refuses. */
export const refreshUntilRefused = ({ state }: { state: { error: Error | null } }) =>
  isRefused(state.error) ? (false as const) : FAMILY_REFRESH_MS;

export function useFamilyLists(membership: string | null) {
  const client = useQueryClient();
  const refuse = useFamilyRefusal();
  const query = useQuery({
    queryKey: familyKeys.lists(membership ?? ''),
    queryFn: ({ signal }) =>
      familyRequest<{ lists: FamilyListSummary[] }>('/lists', { membership, signal }).then(
        ({ lists }) => lists
      ),
    enabled: membership !== null,
    staleTime: 0,
    retry: familyRetry,
    refetchInterval: refreshUntilRefused,
    refetchOnWindowFocus: true,
  });
  useEffect(() => refuse(query.error), [query.error, refuse]);

  const refresh = () => {
    if (membership) void client.invalidateQueries({ queryKey: familyKeys.lists(membership) });
  };
  return {
    lists: query.data,
    failed: query.data === undefined && query.isError,
    retry: query.refetch,
    create: async (name: string) => {
      const { id } = await familyRequest<{ id: string }>('/lists', {
        method: 'POST',
        body: { name },
        membership,
      });
      refresh();
      return id;
    },
    remove: async (listId: string) => {
      await familyRequest(`/lists/${listId}`, { method: 'DELETE', membership });
      refresh();
    },
  };
}
