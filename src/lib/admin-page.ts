import { redirect } from 'next/navigation';
import { readAdminAccess } from '@/lib/auth-guards';

/**
 * The server gate for pages and layouts under /admin (AGE-2094). Signed-out visitors, guests and
 * non-administrators keep today's redirect to the shop. A refused administrator gets the access
 * state back, so the caller renders no admin data (the layout shows the refusal page instead).
 */
export async function readAdminPageAccess() {
  const access = await readAdminAccess();
  if (access.status === 'denied') redirect('/');
  return access;
}
