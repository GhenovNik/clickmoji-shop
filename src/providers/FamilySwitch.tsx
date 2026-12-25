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
  // Here and not in the family part: that has left the screen by now and can clear nothing.
  useEffect(() => {
    if (!refused) return;
    void client.cancelQueries({ queryKey: familyKeys.data });
    client.removeQueries({ queryKey: familyKeys.data });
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
