import type { FastifyReply, FastifyRequest } from "fastify";
import { API_TOKEN_PREFIX, type AuthStore, type UserProfile } from "./authStore.js";

export const SESSION_COOKIE = "kf_session";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AuthHelpers {
  getCurrentUser(request: FastifyRequest): UserProfile | null;
  requireUser(request: FastifyRequest): UserProfile;
  /**
   * Browser-only auth: the signed-in Plex session in production, dev-bypass user locally.
   * Never accepts a bearer PAT (used to gate /api/tokens endpoints).
   */
  requireBrowserUser(request: FastifyRequest): UserProfile;
  getSessionUser(request: FastifyRequest): UserProfile | null;
  startSession(reply: FastifyReply, userId: string): void;
  /** Slides a valid session's expiry forward and re-issues its cookie. */
  refreshSession(request: FastifyRequest, reply: FastifyReply): void;
  endSession(request: FastifyRequest, reply: FastifyReply): void;
}

export interface AuthOptions {
  /** Numeric plex.tv account ID of the Plex server owner. Unset means no browser session is valid. */
  ownerPlexAccountId?: number;
  session?: {
    secure: boolean;
    ttlDays: number;
  };
  devBypass?: {
    active: boolean;
    email: string;
  };
}

export interface CookieOptions {
  secure: boolean;
  maxAgeSeconds: number;
}

export function readCookie(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (typeof header !== "string") return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value) || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  const attributes = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${options.maxAgeSeconds}`,
    "HttpOnly",
    "SameSite=Lax"
  ];
  if (options.secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function appendSetCookie(reply: FastifyReply, cookie: string): void {
  const existing = reply.getHeader("set-cookie");
  const cookies = existing === undefined ? [] : Array.isArray(existing) ? existing.map(String) : [String(existing)];
  reply.header("set-cookie", [...cookies, cookie]);
}

function extractBearerToken(authorization: unknown): string | null {
  if (typeof authorization !== "string") return null;
  const match = authorization.match(/^Bearer\s+(\S+)$/);
  if (!match) return null;
  const token = match[1];
  return token.startsWith(API_TOKEN_PREFIX) ? token : null;
}

export function createAuthHelpers(store: AuthStore, options: AuthOptions = {}): AuthHelpers {
  const { ownerPlexAccountId, devBypass } = options;
  const sessionSecure = options.session?.secure ?? true;
  const sessionTtlMs = (options.session?.ttlDays ?? 180) * DAY_MS;

  function getSessionUser(request: FastifyRequest): UserProfile | null {
    return store.getUserBySession(readCookie(request, SESSION_COOKIE), ownerPlexAccountId);
  }

  function resolveDevBypassUser(): UserProfile | null {
    if (!devBypass?.active) return null;
    try {
      return store.getOrCreateUserByEmail(devBypass.email);
    } catch {
      return null;
    }
  }

  function resolveBearerUser(request: FastifyRequest): UserProfile | null {
    const token = extractBearerToken(request.headers["authorization"]);
    if (!token) return null;
    const tokenUser = store.getUserByApiToken(token);
    if (tokenUser) {
      try {
        store.touchApiToken(token);
      } catch {
        // best-effort; never fail the request on touch
      }
    }
    return tokenUser;
  }

  function getCurrentUser(request: FastifyRequest): UserProfile | null {
    return resolveBearerUser(request) ?? getSessionUser(request) ?? resolveDevBypassUser();
  }

  function requireUser(request: FastifyRequest): UserProfile {
    const user = getCurrentUser(request);
    if (!user) {
      const error = new Error("Authentication required.");
      Object.assign(error, { statusCode: 401 });
      throw error;
    }
    return user;
  }

  function requireBrowserUser(request: FastifyRequest): UserProfile {
    const user = getSessionUser(request) ?? resolveDevBypassUser();
    if (!user) {
      const error = new Error("This endpoint requires a browser session.");
      Object.assign(error, { statusCode: 401 });
      throw error;
    }
    return user;
  }

  function setSessionCookie(reply: FastifyReply, token: string): void {
    appendSetCookie(reply, serializeCookie(SESSION_COOKIE, token, { secure: sessionSecure, maxAgeSeconds: sessionTtlMs / 1000 }));
  }

  function startSession(reply: FastifyReply, userId: string): void {
    setSessionCookie(reply, store.createSession(userId, sessionTtlMs));
  }

  function refreshSession(request: FastifyRequest, reply: FastifyReply): void {
    const token = readCookie(request, SESSION_COOKIE);
    if (!token || !store.getUserBySession(token, ownerPlexAccountId)) return;
    store.refreshSession(token, sessionTtlMs);
    setSessionCookie(reply, token);
  }

  function endSession(request: FastifyRequest, reply: FastifyReply): void {
    store.destroySession(readCookie(request, SESSION_COOKIE));
    appendSetCookie(reply, serializeCookie(SESSION_COOKIE, "", { secure: sessionSecure, maxAgeSeconds: 0 }));
  }

  return {
    getCurrentUser,
    requireUser,
    requireBrowserUser,
    getSessionUser,
    startSession,
    refreshSession,
    endSession
  };
}
