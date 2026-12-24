'use client';

import { useCallback, useEffect } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { useTranslations } from 'next-intl';
import { FAMILY_ERROR_TEXT } from '@/lib/family/errors';
import type { FamilyView } from '@/lib/family/membership';
import { familyKeys } from '@/lib/query-keys';
import { useFamilySwitch } from '@/providers/FamilySwitch';
import { useSessionVerificationPending } from '@/providers/QueryProvider';
import { familyRequest, FamilyRequestError } from './family-request';

/** Changes of others have to appear within 10 seconds (FR-6). */
export const FAMILY_REFRESH_MS = 5_000;

/** Forgets the data of every membership but the present one, also the answers still on the way. */
export function forgetFormerFamilies(client: QueryClient, membership: string | null) {
  const former = {
    queryKey: familyKeys.data,
    predicate: ({ queryKey }: { queryKey: readonly unknown[] }) => queryKey[2] !== membership,
  };
  void client.cancelQueries(former);
  client.removeQueries(former);
}

/**
 * Takes over what a request of this person has just changed; `undefined` only asks again. A read
 * that began before the change is dropped, so its older answer cannot take the change back.
 */
export async function adoptFamily(client: QueryClient, family: FamilyView | null | undefined) {
  await client.cancelQueries({ queryKey: familyKeys.mine });
  if (family !== undefined) {
    client.setQueryData(familyKeys.mine, family);
    forgetFormerFamilies(client, family?.membership ?? null);
  }
  void client.invalidateQueries({ queryKey: familyKeys.mine });
}

/**
 * The server has refused a membership, so its data leaves the screen and the memory before anything
 * else is asked: that answer may never come. A later membership is not touched. A refusal about one
 * list or member does not say whether the family is over or only that part; then the family is asked,
 * and without an answer it is forgotten too.
 */
async function forgetRefused(client: QueryClient, { subject }: FamilyRequestError) {
  const { membership, part } = subject;
  const isPresent = () =>
    client.getQueryData<FamilyView | null>(familyKeys.mine)?.membership === membership;
  if (membership && !part && isPresent()) return adoptFamily(client, null);
  if (membership) {
    const data = { queryKey: [...familyKeys.data, membership] };
    client.removeQueries(part ? { ...data, type: 'inactive' } : data);
  }
  await client.invalidateQueries({ queryKey: familyKeys.mine });
  const mine = client.getQueryCache().find({ queryKey: familyKeys.mine });
  if (membership && mine?.state.status === 'error' && isPresent()) {
    mine.setState({ data: undefined });
    forgetFormerFamilies(client, null);
  }
}

/** A refusal is final; only a request without a readable answer is worth another try. */
export const familyRetry = (failures: number, error: Error) =>
  failures < 1 && error instanceof FamilyRequestError && error.code === 'FAMILY_FAILED';

/**
 * What a refusal says about the page itself: the family part is off, or this membership is over.
 * Every family query and mutation passes its error here.
 */
export function useFamilyRefusal() {
  const client = useQueryClient();
  const { turnOff } = useFamilySwitch();
  return useCallback(
    (error: unknown) => {
      if (!(error instanceof FamilyRequestError)) return;
      if (error.code === 'FAMILY_OFF') turnOff();
      if (error.code === 'FAMILY_NOT_FOUND') void forgetRefused(client, error);
    },
    [client, turnOff]
  );
}

/** The family of the signed-in person. Asks nothing while the switch is off or for a guest. */
export function useFamily({ live = false }: { live?: boolean } = {}) {
  const client = useQueryClient();
  const { data: session } = useSession();
  const sessionPending = useSessionVerificationPending();
  const { enabled } = useFamilySwitch();
  const allowed = enabled && Boolean(session?.user) && !session?.user.isGuest;
  const query = useQuery({
    queryKey: familyKeys.mine,
    queryFn: ({ signal }) =>
      familyRequest<{ family: FamilyView | null }>('', { signal }).then(({ family }) => family),
    enabled: allowed && !sessionPending,
    staleTime: 0,
    retry: familyRetry,
    refetchInterval: live ? FAMILY_REFRESH_MS : false,
    refetchOnWindowFocus: true,
  });

  const refuse = useFamilyRefusal();
  const { data, error, isSuccess } = query;
  useEffect(() => refuse(error), [error, refuse]);
  const membership = data?.membership ?? null;
  useEffect(() => {
    if (!allowed || isSuccess) forgetFormerFamilies(client, allowed ? membership : null);
  }, [allowed, client, isSuccess, membership]);

  return {
    allowed,
    /** `undefined` until it is known. */
    family: allowed ? data : undefined,
    failed: allowed && data === undefined && query.isError,
    retry: query.refetch,
  };
}

/** The text of a failed family request in the language of the screen. */
export function useFamilyErrorText() {
  const t = useTranslations('family.errors');
  return useCallback(
    (error: unknown) =>
      t(error instanceof FamilyRequestError ? FAMILY_ERROR_TEXT[error.code] : 'failed'),
    [t]
  );
}
