import type { Session } from 'next-auth';

/** Reads the session from the server. An answer that is not clearly a session or its absence throws. */
export async function readSession(signal: AbortSignal): Promise<Session | null> {
  const response = await fetch('/api/auth/session', { cache: 'no-store', signal });
  if (!response.ok) throw new Error('Session check failed');
  const data: unknown = await response.json();
  if (data === null) return null;
  if (typeof data === 'object' && !Array.isArray(data)) {
    // NextAuth v4 returns an empty JSON object for a signed-out session.
    if (Object.keys(data).length === 0) return null;
    const session = data as Session;
    if (
      typeof session.user?.id === 'string' &&
      session.user.id &&
      typeof session.expires === 'string'
    ) {
      return session;
    }
  }
  throw new Error('Invalid session response');
}
