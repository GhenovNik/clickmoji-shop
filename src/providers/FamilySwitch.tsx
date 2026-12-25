'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { familyKeys } from '@/lib/query-keys';

const FamilySwitchContext = createContext<{
  enabled: boolean;
  /** It was on when the page was opened and is off now. */
  refused: boolean;
  turnOff: () => void;
}>({
  enabled: false,
  refused: false,
  turnOff: () => {},
});

/**
 * The switch of the family lists on the screen (AGE-2097, FR-8c). The server gives its value with
 * the page. A page that was open before it was switched off learns it from the first refusal, and
 * from then on shows what it shows without the family part. Without this provider it is off.
 */
export function FamilySwitchProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const [refused, setRefused] = useState(false);
  const turnOff = useCallback(() => setRefused(true), []);
  const client = useQueryClient();
  // Here and not in the family part: that has left the screen by now and can clear nothing. A change
  // that began before the refusal still has its answer to come and may put the family back, so the
  // cache is watched for as long as the page is open.
  useEffect(() => {
    if (!refused) return;
    const family = { queryKey: familyKeys.all };
    void client.cancelQueries(family);
    client.removeQueries(family);
    return client.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey[0] === familyKeys.all[0] && query.state.data !== undefined) {
        client.removeQueries({ queryKey: query.queryKey, exact: true });
      }
    });
  }, [client, refused]);
  const value = useMemo(
    () => ({ enabled: enabled && !refused, refused, turnOff }),
    [enabled, refused, turnOff]
  );
  return <FamilySwitchContext.Provider value={value}>{children}</FamilySwitchContext.Provider>;
}

export function useFamilySwitch() {
  return useContext(FamilySwitchContext);
}
