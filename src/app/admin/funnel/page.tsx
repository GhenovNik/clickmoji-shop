import { readAdminPageAccess } from '@/lib/admin-page';
import { getFunnelReport } from '@/lib/funnel-analytics';
import FunnelDashboard from '@/components/admin/funnel/FunnelDashboard';

export const dynamic = 'force-dynamic';

export default async function AdminFunnelPage() {
  const access = await readAdminPageAccess();
  if (access.status !== 'owner') return null;

  const report = await getFunnelReport();
  return <FunnelDashboard report={report} />;
}
