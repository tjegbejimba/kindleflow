import { createAuthHelpers, SESSION_COOKIE, type AuthHelpers } from "../../server/auth.js";
import type { AuthStore } from "../../server/authStore.js";

export const TEST_OWNER_PLEX_ID = 424242;

export function createOwnerAuth(store: AuthStore): AuthHelpers {
  return createAuthHelpers(store, { ownerPlexAccountId: TEST_OWNER_PLEX_ID, session: { secure: false, ttlDays: 1 } });
}

/** Signs in `email` as the linked Plex owner and returns a Cookie header value for its session. */
export function ownerSessionCookie(store: AuthStore, email: string): string {
  const user = store.getOrCreateUserByEmail(email);
  const linked = store.linkPlexOwnerAccount({ plexAccountId: TEST_OWNER_PLEX_ID, plexEmail: email });
  if (!linked.ok || linked.userId !== user.id) {
    throw new Error(`Could not link ${email} as the test Plex owner.`);
  }
  return `${SESSION_COOKIE}=${store.createSession(user.id, 60 * 60 * 1000)}`;
}
