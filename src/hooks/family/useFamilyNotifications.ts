'use client';

import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { FamilyNotices } from '@/lib/family/notifications';
import { familyKeys } from '@/lib/query-keys';
import { familyRequest } from './family-request';
import { familyRetry, useFamilyRefusal } from './useFamily';
import { refreshUntilRefused } from './useFamilyLists';

/** The notifications of the person in this membership. Asks nothing while there is none. */
export function useFamilyNotifications(membership: string | null) {
  const client = useQueryClient();
  const refuse = useFamilyRefusal();
  const queryKey = familyKeys.notifications(membership ?? '');
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => familyRequest<FamilyNotices>('/notifications', { membership, signal }),
    enabled: membership !== null,
    staleTime: 0,
    retry: familyRetry,
    refetchInterval: refreshUntilRefused,
    refetchOnWindowFocus: true,
  });
  useEffect(() => refuse(query.error), [query.error, refuse]);

  const { mutate: markRead, isPending: marking } = useMutation({
    mutationFn: (ids: string[]) =>
      familyRequest('/notifications/read', { method: 'POST', body: { ids }, membership }),
    // Also drops an answer that was read before the marks were written.
    onSuccess: () => client.invalidateQueries({ queryKey }),
    onError: refuse,
  });

  return {
    /** `undefined` until it is known. */
    notifications: query.data?.notifications,
    unread: query.data?.unread,
    /** Changes with every answer. */
    readAt: query.dataUpdatedAt,
    failed: query.data === undefined && query.isError,
    retry: query.refetch,
    markRead,
    marking,
  };
}
