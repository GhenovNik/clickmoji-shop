'use client';

import { createContext, useContext, type ReactNode } from 'react';

const OwnVariantsSwitchContext = createContext(false);

/**
 * The switch of the own variants on the screen (AGE-1980, FR-15): whether one may be made or
 * renamed. The server gives its value with the page. Without this provider it is off.
 */
export function OwnVariantsSwitchProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  return (
    <OwnVariantsSwitchContext.Provider value={enabled}>
      {children}
    </OwnVariantsSwitchContext.Provider>
  );
}

export function useOwnVariantsSwitch() {
  return useContext(OwnVariantsSwitchContext);
}
