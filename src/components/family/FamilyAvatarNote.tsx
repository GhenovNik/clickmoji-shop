'use client';

import { useTranslations } from 'next-intl';
import { useFamily } from '@/hooks/family/useFamily';

/** Tells a member where the family sees the picture that is being chosen. Mounted only while it is on. */
export default function FamilyAvatarNote() {
  const t = useTranslations('family.avatar');
  const { family } = useFamily();
  if (!family) return null;
  return <p className="text-center text-muted-foreground">{t('visible')}</p>;
}
