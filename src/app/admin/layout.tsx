import { NextIntlClientProvider } from 'next-intl';
import { messages } from '@/i18n/messages';
import { readAdminPageAccess } from '@/lib/admin-page';
import AdminOwnerRefusal from './AdminOwnerRefusal';

export const dynamic = 'force-dynamic';

// The server gate for the whole /admin subtree (AGE-2094). Client pages below fetch their data
// from APIs that apply the same owner check; server pages re-check on their own because a layout
// is not re-rendered on client navigation inside the subtree.
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const access = await readAdminPageAccess();

  // Resolved here, so the refusal is part of this server render, not a separate async child.
  const content =
    access.status === 'owner'
      ? children
      : await AdminOwnerRefusal({ reason: access.reason, accountId: access.accountId });

  // Administration is Russian for any shopper language. The shopper layout around it may survive
  // a client navigation into /admin, so this subtree gets its own Russian provider.
  return (
    <NextIntlClientProvider locale="ru" messages={messages.ru} timeZone="UTC">
      <div lang="ru">{content}</div>
    </NextIntlClientProvider>
  );
}
