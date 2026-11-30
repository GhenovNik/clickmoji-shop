'use client';

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { SessionProvider } from 'next-auth/react';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';
import { QueryProvider, type IdentityHolder } from '@/providers/QueryProvider';

type RequestSessionRefresh = () => void;

const SessionRefreshContext = createContext<RequestSessionRefresh | null>(null);

/**
 * Returns a function that makes every session consumer re-read `/api/auth/session` right away.
 * Needed after an anonymous client gains a session (guest Start): next-auth's `update()` is a
 * no-op while the client session is still null, so the provider is re-mounted to fetch it again.
 */
export function useRequestSessionRefresh(): RequestSessionRefresh {
  const request = useContext(SessionRefreshContext);
  if (!request) {
    throw new Error('useRequestSessionRefresh must be used inside <Providers />');
  }
  return request;
}

export default function Providers({ children }: { children: React.ReactNode }) {
  const holder = useRef<IdentityHolder | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const requestSessionRefresh = useCallback(() => {
    if (holder.current) purchaseIntentStore(holder.current.client).suspendSession();
    setSessionEpoch((epoch) => epoch + 1);
  }, []);
  const contextValue = useMemo(() => requestSessionRefresh, [requestSessionRefresh]);

  // The holder lives above the keyed session refresh and owns the current client's store.
  const lifetime = useRef(0);
  useLayoutEffect(() => {
    const mounted = ++lifetime.current;
    return () => {
      const client = holder.current?.client;
      if (!client) return;
      // Strict Mode immediately sets the owner back up. Only dispose after a real unmount.
      const store = purchaseIntentStore(client);
      store.suspendSession(false);
      queueMicrotask(() => {
        if (mounted !== lifetime.current) return;
        store.dispose();
        client.clear();
      });
    };
  }, []);

  return (
    <SessionRefreshContext.Provider value={contextValue}>
      <SessionProvider key={sessionEpoch}>
        <QueryProvider holder={holder}>{children}</QueryProvider>
      </SessionProvider>
    </SessionRefreshContext.Provider>
  );
}
