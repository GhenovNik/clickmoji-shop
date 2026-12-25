import { useTranslations } from 'next-intl';
import type { FamilyActor } from '@/lib/family/people';

/** The name of a person of the family, or the neutral word for one without a name or an account. */
export function useActorName() {
  const t = useTranslations('family.list');
  return ({ id, name }: FamilyActor) =>
    name?.trim() || t(id === null ? 'accountGone' : 'memberUnnamed');
}
