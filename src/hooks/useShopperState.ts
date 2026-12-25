'use client';

import { useSession } from 'next-auth/react';
import { useSessionVerificationPending } from '@/providers/QueryProvider';

/**
 * Who is on the screen (AGE-2113). An action that needs an account asks for `account`: neither
 * "not a guest" nor "no answer yet" is a right. While it is `loading` a screen shows no such action,
 * no offer, and sends no request to a method that is closed for guests.
 */
export type ShopperState = 'loading' | 'visitor' | 'guest' | 'account';

export function useShopperState(): ShopperState {
  const { data, status } = useSession();
  const pending = useSessionVerificationPending();
  if (pending) return 'loading';
  if (data?.user) return data.user.isGuest ? 'guest' : 'account';
  return status === 'unauthenticated' ? 'visitor' : 'loading';
}
