import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import JoinFamilyScreen from '@/components/family/JoinFamilyScreen';
import { familyListsEnabled } from '@/lib/family/switch';

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function JoinFamilyPage() {
  if (!familyListsEnabled()) notFound();
  return <JoinFamilyScreen />;
}
