import { notFound } from 'next/navigation';
import FamilyListsScreen from '@/components/family/FamilyListsScreen';
import { familyListsEnabled } from '@/lib/family/switch';

export default function FamilyListsPage() {
  if (!familyListsEnabled()) notFound();
  return <FamilyListsScreen />;
}
