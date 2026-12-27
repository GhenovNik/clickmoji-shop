import { readAdminPageAccess } from '@/lib/admin-page';
import { hideFailure } from '@/lib/log-failure';
import { getFunnelReport } from '@/lib/funnel-analytics';
import FunnelDashboard from '@/components/admin/funnel/FunnelDashboard';

export const dynamic = 'force-dynamic';

export default async function AdminFunnelPage() {
  const access = await readAdminPageAccess();
  if (access.status !== 'owner') return null;

  const report = await hideFailure('The funnel was not read', () => getFunnelReport());
  return <FunnelDashboard report={report} />;
}
