'use client';

import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react';
import type { MutableRefObject } from 'react';
import { useSession } from 'next-auth/react';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';
import { eraseDraftOfOthers } from '@/lib/own-product-draft';
import { queryKeys } from '@/lib/query-keys';
import { refreshQueryCache } from '@/lib/refresh-query-cache';
import { usePersonalPicture } from '@/store/personalPicture';

const SessionVerificationPending = createContext(false);

export function useSessionVerificationPending() {
  return useContext(SessionVerificationPending);
}

export function SessionObserver() {
  const client = useQueryClient();
  const { data, status } = useSession();
  useEffect(() => {
    purchaseIntentStore(client).observeSession(status, data?.user?.id ?? null);
  }, [client, data?.user?.id, status]);
  return null;
}

function createClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5 * 60 * 1000, // Keep fetched data fresh for five minutes.
        gcTime: 10 * 60 * 1000, // Retain inactive queries for ten minutes.
        refetchOnWindowFocus: false,
        retry: 1,
      },
    },
  });
}

export type IdentityHolder = {
  identity: string | null;
  client: QueryClient;
  generation: number;
  /** Whether the last verified session of this identity was a guest's. */
  isGuest?: boolean;
};

// What a guest may not read, or reads with other rights, by the account it becomes.
const CHANGED_BY_PROMOTION = [
  queryKeys.lists(),
  queryKeys.listPrefix(),
  queryKeys.history(),
  queryKeys.favorites(),
];

export function QueryProvider({
  children,
  holder,
  checkingSession,
  onSessionChange,
}: {
  children: React.ReactNode;
  holder: MutableRefObject<IdentityHolder | null>;
  checkingSession: { identity?: string | null } | null;
  onSessionChange: () => void;
}) {
  const { data, status } = useSession();
  let observed: string | null | undefined;
  if (status === 'unauthenticated') observed = null;
  const userId = data?.user?.id;
  if (status === 'authenticated' && typeof userId === 'string' && userId) observed = userId;

  const isGuest = data?.user ? Boolean(data.user.isGuest) : undefined;

  const [provisionalClient] = useState(createClient);
  const [current, setCurrent] = useState(() => holder.current);
  // A logout or account change reported by NextAuth takes precedence over our refresh.
  const sessionChanged =
    checkingSession?.identity !== undefined &&
    observed !== undefined &&
    observed !== checkingSession.identity;
  const identity = checkingSession && !sessionChanged ? undefined : observed;
  let selected = current;
  if (identity !== undefined && (!current || identity !== current.identity)) {
    selected = { identity, client: createClient(), generation: (current?.generation ?? 0) + 1 };
    setCurrent(selected);
  }

  useLayoutEffect(() => {
    const previous = holder.current;
    if (identity === undefined) {
      if (previous) purchaseIntentStore(previous.client).suspendSession();
      return;
    }
    if (!selected) return;
    if (previous && previous.client !== selected.client) {
      purchaseIntentStore(previous.client).dispose();
      previous.client.clear();
    }
    holder.current = selected;
    // Nothing of one account, a chosen photo included, is left for the next one (AGE-2098).
    usePersonalPicture.getState().observeOwner(identity);
    // An expired sign-in keeps the typed text for its return; another account does not see it.
    if (typeof identity === 'string') eraseDraftOfOthers(identity);
    const store = purchaseIntentStore(selected.client);
    store.retainProvider();
    store.observeSession(status, identity);
    if (sessionChanged) onSessionChange();
    // A promotion keeps the id and therefore this cache (AGE-2113), so its data is loaded again.
    if (selected.isGuest && isGuest === false) {
      refreshQueryCache(selected.client, CHANGED_BY_PROMOTION);
    }
    selected.isGuest = isGuest;
  }, [holder, identity, isGuest, onSessionChange, selected, sessionChanged, status]);

  // Once an account has been seen the subtree may contain account-scoped queries, including
  // catalog queries. Withhold it until the same owner is verified or a fresh cache is selected.
  if (identity === undefined && typeof selected?.identity === 'string') return null;
  const verified = identity !== undefined && selected;

  return (
    <QueryClientProvider
      key={verified ? verified.generation : 0}
      client={verified ? verified.client : provisionalClient}
    >
      <SessionVerificationPending.Provider value={identity === undefined}>
        {children}
      </SessionVerificationPending.Provider>
      <ReactQueryDevtools initialIsOpen={false} />
    </QueryClientProvider>
  );
}
