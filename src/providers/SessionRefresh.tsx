'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Session } from 'next-auth';
import { useSession } from 'next-auth/react';
import { readSession } from '@/lib/read-session';

/** `session` is a newer answer of the server for the session `instead` of next-auth. */
type Refreshed = { instead: Session; session: Session };

const RefreshContext = createContext<{ refresh: () => void; refreshed: Refreshed | null }>({
  refresh: () => {},
  refreshed: null,
});

/**
 * Asks the server for the session again after a person changed what `useRefreshedSession` shows,
 * such as the own name. It gives nothing to the server and never fails: when the answer does not
 * come, everybody keeps the session they have.
 */
export function useRefreshSession(): () => void {
  return useContext(RefreshContext).refresh;
}

/** `useSession` with the answer of the last refresh, for a component that shows the person. */
export function useRefreshedSession() {
  const own = useSession();
  const { refreshed } = useContext(RefreshContext);
  // The answer stands only for the session it was accepted for. Every later one from next-auth,
  // a sign-out too, comes first again.
  return refreshed && own.status === 'authenticated' && own.data === refreshed.instead
    ? { ...own, data: refreshed.session }
    : own;
}

/**
 * Has to be inside SessionProvider. `update()` of next-auth and `useRequestSessionRefresh` are not
 * used here: the first sets the status to `loading`, the second mounts the application again, and
 * both take the open page away together with its message.
 */
export function SessionRefresh({ children }: { children: ReactNode }) {
  const { data: current } = useSession();
  const latest = useRef(current);
  useEffect(() => {
    latest.current = current;
  }, [current]);

  const [refreshed, setRefreshed] = useState<Refreshed | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const refresh = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    void readSession(controller.signal).then(
      (session) => {
        const instead = latest.current;
        if (controller.signal.aborted || !session || !instead) return;
        if (session.user.id === instead.user.id) setRefreshed({ instead, session });
      },
      () => {}
    );
  }, []);

  const value = useMemo(() => ({ refresh, refreshed }), [refresh, refreshed]);
  return <RefreshContext.Provider value={value}>{children}</RefreshContext.Provider>;
}
