'use client';

import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { useEffect, useState } from 'react';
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

export function QueryProvider({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 5 * 60 * 1000, // Keep fetched data fresh for five minutes.
            gcTime: 10 * 60 * 1000, // Retain inactive queries for ten minutes.
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      })
  );

  useEffect(() => {
    const store = purchaseIntentStore(queryClient);
    store.retainProvider();
    return () => store.dispose();
  }, [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <SessionObserver />
      {children}
      <ReactQueryDevtools initialIsOpen={false} />
    </QueryClientProvider>
  );
}
