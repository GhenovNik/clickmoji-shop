'use client';

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
} from 'react';
import { SessionProvider } from 'next-auth/react';
import type { Session } from 'next-auth';
import { purchaseIntentStore } from '@/hooks/purchaseIntent';
import { QueryProvider, type IdentityHolder } from '@/providers/QueryProvider';

type RequestSessionRefresh = () => void;

const SessionRefreshContext = createContext<RequestSessionRefresh | null>(null);

async function readSession(signal: AbortSignal): Promise<Session | null> {
  const response = await fetch('/api/auth/session', { cache: 'no-store', signal });
  if (!response.ok) throw new Error('Session check failed');
  const data: unknown = await response.json();
  if (data === null) return null;
  if (typeof data === 'object' && !Array.isArray(data)) {
    // NextAuth v4 returns an empty JSON object for a signed-out session.
    if (Object.keys(data).length === 0) return null;
    const session = data as Session;
    if (
      typeof session.user?.id === 'string' &&
      session.user.id &&
      typeof session.expires === 'string'
    ) {
      return session;
    }
  }
  throw new Error('Invalid session response');
}

/**
 * Returns a function that makes every session consumer re-read `/api/auth/session` right away.
 * Needed after an anonymous client gains a session (guest Start): next-auth's `update()` is a
 * no-op while the client session is still null. Remount with the verified response so every
 * consumer sees the new session together.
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
  const [source, setSource] = useState<{ epoch: number; session?: Session | null }>({ epoch: 0 });
  const [checkingSession, setCheckingSession] = useState<{ identity?: string | null } | null>(null);
  const [replacement, setReplacement] = useState<{ session: Session | null } | null>(null);
  const request = useRef<AbortController | null>(null);
  const requestSessionRefresh = useCallback(() => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    if (holder.current) purchaseIntentStore(holder.current.client).suspendSession();
    setCheckingSession({ identity: holder.current?.identity });
    void readSession(controller.signal).then(
      (session) => {
        if (request.current !== controller) return;
        setReplacement({ session });
      },
      () => {
        // Stay unverified and retry on a new browser signal. A failed read carries no identity.
        if (request.current === controller) request.current = null;
      }
    );
  }, []);
  const acceptSessionChange = useCallback(() => {
    request.current?.abort();
    request.current = null;
    setCheckingSession(null);
  }, []);

  useEffect(() => {
    if (!replacement) return;
    // NextAuth's unmount effect clears its module-level session. Let it run before mounting
    // with the verified seed, otherwise the new provider issues a second, ambiguous request.
    request.current = null;
    setSource(({ epoch }) => ({ epoch: epoch + 1, session: replacement.session }));
    setReplacement(null);
    setCheckingSession(null);
  }, [replacement]);

  useEffect(() => {
    if (!checkingSession) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') requestSessionRefresh();
    };
    window.addEventListener('online', requestSessionRefresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', requestSessionRefresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [checkingSession, requestSessionRefresh]);

  // The holder lives above the keyed session refresh and owns the current client's store.
  const lifetime = useRef(0);
  useLayoutEffect(() => {
    const mounted = ++lifetime.current;
    return () => {
      const client = holder.current?.client;
      // Strict Mode immediately sets the owner back up. Only dispose after a real unmount.
      if (client) purchaseIntentStore(client).suspendSession(false);
      queueMicrotask(() => {
        if (mounted !== lifetime.current) return;
        request.current?.abort();
        request.current = null;
        if (client) {
          purchaseIntentStore(client).dispose();
          client.clear();
        }
      });
    };
  }, []);

  return (
    <SessionRefreshContext.Provider value={requestSessionRefresh}>
      {!replacement && (
        <SessionProvider
          key={source.epoch}
          session={source.session}
          refetchOnWindowFocus={!checkingSession}
        >
          <QueryProvider
            holder={holder}
            checkingSession={checkingSession}
            onSessionChange={acceptSessionChange}
          >
            {children}
          </QueryProvider>
        </SessionProvider>
      )}
    </SessionRefreshContext.Provider>
  );
}
