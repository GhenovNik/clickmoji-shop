import { useTranslations } from 'next-intl';
import { UserRound } from 'lucide-react';
import { Avatar } from '@/components/ui/Avatar';
import type { FamilyActor, SeenPerson } from '@/lib/family/people';

/** The name of a person of the family, or the neutral word for one without a name or an account. */
export function useActorName() {
  const t = useTranslations('family.list');
  return ({ id, name }: FamilyActor) =>
    name?.trim() || t(id === null ? 'accountGone' : 'memberUnnamed');
}

/** The line about the buyer who was chosen when the list was published. */
export function useBuyerText() {
  const t = useTranslations('family.buyer');
  const actorName = useActorName();
  return (buyer: SeenPerson) =>
    buyer.me ? t('chosenYou') : t('chosen', { name: actorName(buyer) });
}

/** The picture beside what a person did. */
export function ActorPicture({ actor }: { actor: FamilyActor | null }) {
  if (actor?.id) return <Avatar userId={actor.id} image={actor.image} />;
  // Nobody to show: the account is gone, or the event names no person.
  return (
    <span className="flex size-[44px] shrink-0 items-center justify-center rounded-full bg-slate-100 text-muted-foreground">
      <UserRound size={20} aria-hidden="true" />
    </span>
  );
}
