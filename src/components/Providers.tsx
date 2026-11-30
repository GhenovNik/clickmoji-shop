'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { SessionProvider } from 'next-auth/react';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';
import { QueryProvider, SessionObserver, type IdentityHolder } from '@/providers/QueryProvider';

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
  const requestSessionRefresh = useCallback(() => setSessionEpoch((epoch) => epoch + 1), []);
  const contextValue = useMemo(() => requestSessionRefresh, [requestSessionRefresh]);

  // The holder lives above the keyed session refresh and owns the current client's store.
  useEffect(
    () => () => {
      if (holder.current) purchaseIntentStore(holder.current.client).dispose();
    },
    []
  );

  return (
    <SessionRefreshContext.Provider value={contextValue}>
      <SessionProvider key={sessionEpoch}>
        <QueryProvider holder={holder}>
          <SessionObserver />
          {children}
        </QueryProvider>
      </SessionProvider>
    </SessionRefreshContext.Provider>
  );
}
