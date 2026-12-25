import { notFound } from 'next/navigation';
import FamilyListScreen from '@/components/family/FamilyListScreen';
import { familyListsEnabled } from '@/lib/family/switch';

export default async function FamilyListPage({ params }: { params: Promise<{ listId: string }> }) {
  if (!familyListsEnabled()) notFound();
  const { listId } = await params;
  return <FamilyListScreen key={listId} listId={listId} />;
}
