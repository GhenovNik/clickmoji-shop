import { FAMILY_JOIN_PATH } from './protocol';

// The invitation a person opened, kept in this tab until it is accepted or declined: signing in
// and registering leave the page (FR-4). It is not sent anywhere before the press on "Join".
const KEY = 'clickmoji:family-invitation';
// A browser that refuses the storage keeps it while the page is not loaded again.
let memory: string | null = null;

export function rememberInvitation(token: string) {
  memory = token;
  try {
    sessionStorage.setItem(KEY, token);
  } catch {
    // `memory` has it.
  }
}

export function pendingInvitation(): string | null {
  try {
    return sessionStorage.getItem(KEY) ?? memory;
  } catch {
    return memory;
  }
}

export function forgetInvitation() {
  memory = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was stored.
  }
}

/** Where a sign-in without an address of its own leads: back to an open invitation, or home. */
export function afterSignInPath(familyEnabled: boolean): string {
  return familyEnabled && pendingInvitation() ? FAMILY_JOIN_PATH : '/';
}
