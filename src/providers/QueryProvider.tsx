'use client';

import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { useEffect, useState } from 'react';
import type { MutableRefObject } from 'react';
import { useSession } from 'next-auth/react';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';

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

const clientKeys = new WeakMap<QueryClient, number>();
let nextClientKey = 0;
function clientKey(client: QueryClient) {
  if (!clientKeys.has(client)) clientKeys.set(client, ++nextClientKey);
  return clientKeys.get(client);
}

export type IdentityHolder = { identity: string | null | undefined; client: QueryClient };

export function QueryProvider({
  children,
  holder,
}: {
  children: React.ReactNode;
  holder: MutableRefObject<IdentityHolder | null>;
}) {
  const { data, status } = useSession();
  const identity =
    status === 'loading' ? undefined : status === 'authenticated' ? (data?.user?.id ?? null) : null;
  const [current, setCurrent] = useState(
    () => holder.current ?? { identity, client: createClient() }
  );
  let selected = current;
  if (identity !== undefined && current.identity !== undefined && identity !== current.identity) {
    selected = { identity, client: createClient() };
    setCurrent(selected);
  } else if (identity !== undefined && current.identity === undefined) {
    selected = { ...current, identity };
    setCurrent(selected);
  }
  useEffect(() => {
    const previous = holder.current?.client;
    if (previous && previous !== selected.client) purchaseIntentStore(previous).dispose();
    holder.current = selected;
    purchaseIntentStore(selected.client).retainProvider();
  }, [holder, selected]);
  const queryClient = selected.client;

  return (
    <QueryClientProvider key={clientKey(queryClient)} client={queryClient}>
      {children}
      <ReactQueryDevtools initialIsOpen={false} />
    </QueryClientProvider>
  );
}
