/**
 * The administration boundary: `/admin` and everything below it, never a sibling such as
 * `/admin-other`. Shared by the proxy and the client, so it reads no settings.
 */
export function isAdminPath(pathname: string) {
  return pathname === '/admin' || pathname.startsWith('/admin/');
}
