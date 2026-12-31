import Fastify, { type FastifyInstance } from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHelpers, SESSION_COOKIE, type AuthOptions } from "../server/auth.js";
import { AuthStore } from "../server/authStore.js";
import { isAuthDevBypassActive, loadConfig } from "../server/config.js";
import { PLEX_LOGIN_COOKIE, registerPlexAuthRoutes } from "../server/plexAuthRoutes.js";
import { createPlexOAuthClient, type PlexAccount, type PlexOAuthClient } from "../server/plexOAuth.js";

const OWNER_ID = 1001;
const OWNER: PlexAccount = { plexAccountId: OWNER_ID, username: "tj-plex", email: "tj@example.com" };

let tempDir: string;
let dbPath: string;
let store: AuthStore;
let app: FastifyInstance | undefined;

class FakePlex implements PlexOAuthClient {
  account: PlexAccount = OWNER;
  claimed = false;
  pinsCreated = 0;

  async createPin() {
    this.pinsCreated += 1;
    return { id: 500 + this.pinsCreated, code: `code-${this.pinsCreated}` };
  }

  async checkPin() {
    return this.claimed ? { authToken: "plex-token" } : null;
  }

  async getAccount(authToken: string) {
    if (authToken !== "plex-token") throw new Error("bad token");
    return this.account;
  }

  buildAuthUrl(pinCode: string, forwardUrl?: string) {
    return `https://app.plex.tv/auth#!?code=${pinCode}&forwardUrl=${forwardUrl}`;
  }
}

async function buildApp(
  options: { ownerPlexAccountId?: number; ownerEmail?: string; plex?: PlexOAuthClient; auth?: AuthOptions } = {}
) {
  const instance = Fastify();
  const ownerPlexAccountId = "ownerPlexAccountId" in options ? options.ownerPlexAccountId : OWNER_ID;
  const auth = createAuthHelpers(store, {
    ownerPlexAccountId,
    session: { secure: true, ttlDays: 30 },
    ...options.auth
  });
  registerPlexAuthRoutes(instance, {
    store,
    auth,
    plex: options.plex ?? new FakePlex(),
    ownerPlexAccountId,
    ownerEmail: options.ownerEmail,
    appBaseUrl: "https://kindleflow.example.com",
    cookieSecure: true
  });
  instance.get("/api/me", async (request, reply) => {
    auth.refreshSession(request, reply);
    return { user: auth.getCurrentUser(request) };
  });
  instance.get("/api/protected", async (request) => auth.requireUser(request));
  instance.get("/api/browser", async (request) => auth.requireBrowserUser(request));
  await instance.ready();
  app = instance;
  return instance;
}

function setCookies(response: { headers: Record<string, unknown> }): string[] {
  const raw = response.headers["set-cookie"];
  return raw === undefined ? [] : Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function cookieValue(response: { headers: Record<string, unknown> }, name: string): string | undefined {
  const cookie = setCookies(response).find((value) => value.startsWith(`${name}=`));
  return cookie?.slice(name.length + 1).split(";", 1)[0];
}

async function signIn(instance: FastifyInstance, plex: FakePlex) {
  const login = await instance.inject({ method: "GET", url: "/login" });
  const state = cookieValue(login, PLEX_LOGIN_COOKIE);
  const pinId = login.body.match(/pin_id=(\d+)/)?.[1];
  plex.claimed = true;
  return instance.inject({
    method: "GET",
    url: `/auth/plex/callback?pin_id=${pinId}`,
    headers: { cookie: `${PLEX_LOGIN_COOKIE}=${state}` }
  });
}

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "kindleflow-plex-auth-"));
  dbPath = path.join(tempDir, "db.sqlite");
  store = new AuthStore(dbPath);
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  store.close();
  await rm(tempDir, { recursive: true, force: true });
});

describe("Plex owner sign-in", () => {
  it("admits the configured owner, links the existing account by email, and issues a secure session cookie", async () => {
    const existing = store.getOrCreateUserByEmail("tj@example.com");
    const plex = new FakePlex();
    const instance = await buildApp({ plex });

    const login = await instance.inject({ method: "GET", url: "/login" });
    expect(login.statusCode).toBe(200);
    expect(login.headers["cache-control"]).toBe("no-store");
    expect(login.body).toContain("Sign in with Plex");
    expect(login.body).toContain("forwardUrl=https://kindleflow.example.com/auth/plex/return");
    const loginCookie = setCookies(login).find((value) => value.startsWith(`${PLEX_LOGIN_COOKIE}=`))!;
    expect(loginCookie).toMatch(/HttpOnly/);
    expect(loginCookie).toMatch(/SameSite=Lax/);
    expect(loginCookie).toMatch(/Secure/);

    const pinId = login.body.match(/pin_id=(\d+)/)?.[1];
    const cookie = `${PLEX_LOGIN_COOKIE}=${cookieValue(login, PLEX_LOGIN_COOKIE)}`;
    const pending = await instance.inject({ method: "GET", url: `/auth/plex/status?pin_id=${pinId}`, headers: { cookie } });
    expect(pending.json()).toEqual({ status: "pending" });

    plex.claimed = true;
    const ready = await instance.inject({ method: "GET", url: `/auth/plex/status?pin_id=${pinId}`, headers: { cookie } });
    expect(ready.json()).toEqual({ status: "ready" });

    const callback = await instance.inject({ method: "GET", url: `/auth/plex/callback?pin_id=${pinId}`, headers: { cookie } });
    expect(callback.statusCode).toBe(303);
    expect(callback.headers.location).toBe("/");
    const sessionCookie = setCookies(callback).find((value) => value.startsWith(`${SESSION_COOKIE}=`))!;
    expect(sessionCookie).toMatch(/HttpOnly/);
    expect(sessionCookie).toMatch(/SameSite=Lax/);
    expect(sessionCookie).toMatch(/Secure/);
    expect(sessionCookie).toMatch(/Max-Age=2592000/);

    const me = await instance.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: `${SESSION_COOKIE}=${cookieValue(callback, SESSION_COOKIE)}` }
    });
    expect(me.json().user.id).toBe(existing.id);
    expect(me.json().user.displayName).toBe("tj-plex");
    expect(store.getPlexAccountId(existing.id)).toBe(OWNER_ID);

    const replay = await instance.inject({ method: "GET", url: `/auth/plex/callback?pin_id=${pinId}`, headers: { cookie } });
    expect(replay.statusCode).toBe(400);
  });

  it("denies a verified Plex account that is not the owner with a 403 page and no session", async () => {
    store.getOrCreateUserByEmail("friend@example.com");
    const plex = new FakePlex();
    plex.account = { plexAccountId: 2002, username: "friend", email: "friend@example.com" };
    const instance = await buildApp({ plex });

    const callback = await signIn(instance, plex);
    expect(callback.statusCode).toBe(403);
    expect(callback.headers["content-type"]).toContain("text/html");
    expect(callback.body).toContain("only admits the owner");
    expect(cookieValue(callback, SESSION_COOKIE)).toBeUndefined();
    expect(store.getPlexAccountId(store.getOrCreateUserByEmail("friend@example.com").id)).toBeNull();
  });

  it("fails closed when no owner is configured", async () => {
    store.getOrCreateUserByEmail("tj@example.com");
    const plex = new FakePlex();
    const instance = await buildApp({ plex, ownerPlexAccountId: undefined });

    const login = await instance.inject({ method: "GET", url: "/login" });
    expect(login.statusCode).toBe(503);
    expect(plex.pinsCreated).toBe(0);
  });

  it("rejects a callback without the browser's pending sign-in cookie", async () => {
    const plex = new FakePlex();
    const instance = await buildApp({ plex });
    const login = await instance.inject({ method: "GET", url: "/login" });
    const pinId = login.body.match(/pin_id=(\d+)/)?.[1];
    plex.claimed = true;

    const callback = await instance.inject({ method: "GET", url: `/auth/plex/callback?pin_id=${pinId}` });
    expect(callback.statusCode).toBe(400);
    expect(cookieValue(callback, SESSION_COOKIE)).toBeUndefined();
  });
});

describe("Plex owner account linking", () => {
  it("falls back to PLEX_OWNER_EMAIL when the Plex email matches no account, then links by Plex ID", async () => {
    const target = store.getOrCreateUserByEmail("legacy@example.com");
    store.getOrCreateUserByEmail("other@example.com");
    const plex = new FakePlex();
    plex.account = { ...OWNER, email: "plex-only@example.com" };
    const instance = await buildApp({ plex, ownerEmail: "legacy@example.com" });

    const first = await signIn(instance, plex);
    expect(first.statusCode).toBe(303);
    expect(store.getPlexAccountId(target.id)).toBe(OWNER_ID);

    // Later sign-ins resolve by the stored Plex ID even if the Plex email changes.
    expect(store.linkPlexOwnerAccount({ plexAccountId: OWNER_ID, plexEmail: "other@example.com" })).toEqual({
      ok: true,
      userId: target.id,
      linkedVia: "plex-account-id"
    });
  });

  it("refuses to create a new account when existing users do not match", async () => {
    store.getOrCreateUserByEmail("someone@example.com");
    const plex = new FakePlex();
    plex.account = { ...OWNER, email: "unknown@example.com" };
    const instance = await buildApp({ plex });

    const callback = await signIn(instance, plex);
    expect(callback.statusCode).toBe(403);
    expect(callback.body).toContain("PLEX_OWNER_EMAIL");
    expect(cookieValue(callback, SESSION_COOKIE)).toBeUndefined();
    expect(store.linkPlexOwnerAccount({ plexAccountId: OWNER_ID, plexEmail: "unknown@example.com" }).ok).toBe(false);
  });

  it("creates the owner account only on a fresh install with no users", () => {
    const result = store.linkPlexOwnerAccount({ plexAccountId: OWNER_ID, plexEmail: "TJ@example.com" });
    expect(result).toMatchObject({ ok: true, linkedVia: "created" });
    expect(store.getOrCreateUserByEmail("tj@example.com").id).toBe(result.ok && result.userId);
  });
});

describe("session lifecycle", () => {
  async function ownerSession() {
    const user = store.getOrCreateUserByEmail("tj@example.com");
    store.linkPlexOwnerAccount({ plexAccountId: OWNER_ID, plexEmail: "tj@example.com" });
    return { user, cookie: `${SESSION_COOKIE}=${store.createSession(user.id, 60_000)}` };
  }

  it("signs out by destroying the server-side session and clearing the cookie", async () => {
    const { user, cookie } = await ownerSession();
    const instance = await buildApp();
    expect((await instance.inject({ method: "GET", url: "/api/browser", headers: { cookie } })).json().id).toBe(user.id);

    const logout = await instance.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } });
    expect(logout.statusCode).toBe(200);
    expect(setCookies(logout).find((value) => value.startsWith(`${SESSION_COOKIE}=`))).toMatch(/Max-Age=0/);

    expect((await instance.inject({ method: "GET", url: "/api/protected", headers: { cookie } })).statusCode).toBe(401);
  });

  it("rejects expired sessions and slides the expiry of active ones", async () => {
    const user = store.getOrCreateUserByEmail("tj@example.com");
    store.linkPlexOwnerAccount({ plexAccountId: OWNER_ID, plexEmail: "tj@example.com" });
    const expired = store.createSession(user.id, -1);
    expect(store.getUserBySession(expired, OWNER_ID)).toBeNull();

    const active = store.createSession(user.id, 60_000);
    const instance = await buildApp();
    const me = await instance.inject({ method: "GET", url: "/api/me", headers: { cookie: `${SESSION_COOKIE}=${active}` } });
    expect(me.json().user.id).toBe(user.id);
    expect(cookieValue(me, SESSION_COOKIE)).toBe(active);
  });

  it("invalidates sessions when the configured owner changes or is removed", async () => {
    const { cookie } = await ownerSession();
    const changed = await buildApp({ ownerPlexAccountId: 9999 });
    expect((await changed.inject({ method: "GET", url: "/api/protected", headers: { cookie } })).statusCode).toBe(401);
    await changed.close();

    const unset = await buildApp({ ownerPlexAccountId: undefined });
    expect((await unset.inject({ method: "GET", url: "/api/protected", headers: { cookie } })).statusCode).toBe(401);
  });
});

describe("retired header-trust auth", () => {
  const spoofHeaders = {
    "x-auth-request-email": "tj@example.com",
    "x-auth-request-user": "tj",
    "x-auth-request-name": "TJ",
    "x-auth-request-proxy-secret": "anything"
  };

  it("ignores X-Auth-Request-* identity headers everywhere", async () => {
    store.getOrCreateUserByEmail("tj@example.com");
    const instance = await buildApp();

    expect((await instance.inject({ method: "GET", url: "/api/protected", headers: spoofHeaders })).statusCode).toBe(401);
    expect((await instance.inject({ method: "GET", url: "/api/browser", headers: spoofHeaders })).statusCode).toBe(401);
    expect((await instance.inject({ method: "GET", url: "/api/me", headers: spoofHeaders })).json()).toEqual({ user: null });
  });

  it("keeps bearer PATs working for the API but not for browser-only endpoints", async () => {
    const user = store.getOrCreateUserByEmail("tj@example.com");
    const { token } = store.createApiToken(user.id, "cli");
    const instance = await buildApp();
    const headers = { authorization: `Bearer ${token}` };

    expect((await instance.inject({ method: "GET", url: "/api/protected", headers })).json().id).toBe(user.id);
    expect((await instance.inject({ method: "GET", url: "/api/browser", headers })).statusCode).toBe(401);
  });

  it("keeps the dev bypass user for local development", async () => {
    const instance = await buildApp({ auth: { devBypass: { active: true, email: "dev@kindleflow.local" } } });
    const res = await instance.inject({ method: "GET", url: "/api/browser" });
    expect(res.json().email).toBe("dev@kindleflow.local");
  });
});

describe("production database migration", () => {
  it("adds the Plex binding, retires legacy sessions and email-code tables, and keeps users", () => {
    store.close();
    const legacyPath = path.join(tempDir, "legacy.sqlite");
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, display_name TEXT, verified_at TEXT, kindle_email TEXT,
        auto_send_to_kindle INTEGER NOT NULL DEFAULT 1, subscription_retention_days INTEGER NOT NULL DEFAULT 30,
        opds_token TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT
      );
      CREATE TABLE login_codes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE magic_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, used_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO users (id, email, created_at) VALUES ('u1', 'tj@example.com', '2026-01-01'), ('u2', 'tj@work.example.com', '2026-01-01');
      INSERT INTO sessions VALUES ('s1', 'u1', 'legacy-hash', ${Date.now() + 1e9}, '2026-01-01');
    `);
    legacy.close();

    store = new AuthStore(legacyPath);
    store.close();
    const migrated = new DatabaseSync(legacyPath);
    const tables = (migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
      (row) => row.name
    );
    expect(tables).not.toContain("login_codes");
    expect(tables).not.toContain("magic_tokens");
    expect(migrated.prepare("SELECT COUNT(*) AS count FROM sessions").get()).toEqual({ count: 0 });
    expect(migrated.prepare("SELECT id, plex_account_id AS plexAccountId FROM users ORDER BY id").all()).toEqual([
      { id: "u1", plexAccountId: null },
      { id: "u2", plexAccountId: null }
    ]);
    migrated.close();

    // Re-opening is idempotent and keeps new Plex-issued sessions.
    store = new AuthStore(legacyPath);
    store.linkPlexOwnerAccount({ plexAccountId: OWNER_ID, plexEmail: "tj@example.com" });
    const token = store.createSession("u1", 60_000);
    store.close();
    store = new AuthStore(legacyPath);
    expect(store.getUserBySession(token, OWNER_ID)?.id).toBe("u1");
  });
});

describe("plex.tv client", () => {
  function clientReturning(body: unknown, status = 200) {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const client = createPlexOAuthClient({
      clientIdentifier: "kf-test",
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, headers: init.headers as Record<string, string> });
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch
    });
    return { client, calls };
  }

  it("verifies identity with the token in a header and rejects managed or guest profiles", async () => {
    const full = clientReturning({ id: 1001, username: "tj", email: "tj@example.com" });
    await expect(full.client.getAccount("secret-token")).resolves.toEqual({
      plexAccountId: 1001,
      username: "tj",
      email: "tj@example.com"
    });
    expect(full.calls[0].url).toBe("https://plex.tv/api/v2/user");
    expect(full.calls[0].headers["X-Plex-Token"]).toBe("secret-token");

    for (const flags of [{ restricted: true }, { guest: true }]) {
      const managed = clientReturning({ id: 1001, username: "kid", email: "kid@example.com", ...flags });
      await expect(managed.client.getAccount("t")).rejects.toThrow(/managed/);
    }
    await expect(clientReturning({}, 401).client.getAccount("t")).rejects.toThrow(/401/);
  });

  it("treats an unclaimed or expired PIN as not ready and provider errors as failures", async () => {
    expect(await clientReturning({ id: 1, code: "c", authToken: null }).client.checkPin({ id: 1, code: "c" })).toBeNull();
    expect(await clientReturning({}, 404).client.checkPin({ id: 1, code: "c" })).toBeNull();
    await expect(clientReturning({}, 500).client.checkPin({ id: 1, code: "c" })).rejects.toThrow(/500/);
  });
});

describe("loadConfig auth settings", () => {
  it("refuses to start when AUTH_DEV_BYPASS=true and NODE_ENV=production", () => {
    expect(() => loadConfig({ AUTH_DEV_BYPASS: "true", NODE_ENV: "production" } as NodeJS.ProcessEnv)).toThrow(
      /production/i
    );
  });

  it("isAuthDevBypassActive requires NODE_ENV in {development, test}", () => {
    const baseEnv: NodeJS.ProcessEnv = { AUTH_DEV_BYPASS: "true" };
    expect(isAuthDevBypassActive(loadConfig(baseEnv), { NODE_ENV: "development" } as NodeJS.ProcessEnv)).toBe(true);
    expect(isAuthDevBypassActive(loadConfig(baseEnv), { NODE_ENV: "test" } as NodeJS.ProcessEnv)).toBe(true);
    expect(isAuthDevBypassActive(loadConfig(baseEnv), {} as NodeJS.ProcessEnv)).toBe(false);
  });

  it("rejects a malformed AUTH_DEV_EMAIL when bypass is active", () => {
    expect(() =>
      loadConfig({ AUTH_DEV_BYPASS: "true", AUTH_DEV_EMAIL: "not-an-email", NODE_ENV: "development" } as NodeJS.ProcessEnv)
    ).toThrow();
  });

  it("parses the Plex owner settings and fails closed on malformed values", () => {
    const config = loadConfig({
      PLEX_OWNER_ACCOUNT_ID: " 12345 ",
      PLEX_OWNER_EMAIL: "TJ@Example.com",
      APP_BASE_URL: "https://kindleflow.example.com"
    } as NodeJS.ProcessEnv);
    expect(config.plexOwnerAccountId).toBe(12345);
    expect(config.plexOwnerEmail).toBe("tj@example.com");
    expect(config.cookieSecure).toBe(true);
    expect(config.plexClientIdentifier).toMatch(/^kindleflow-[0-9a-f]{24}$/);
    expect(loadConfig({} as NodeJS.ProcessEnv).plexOwnerAccountId).toBeUndefined();

    for (const value of ["tj", "12.5", "-3", "0", "99999999999999999999"]) {
      expect(() => loadConfig({ PLEX_OWNER_ACCOUNT_ID: value } as NodeJS.ProcessEnv)).toThrow(/PLEX_OWNER_ACCOUNT_ID/);
    }
    expect(() => loadConfig({ PLEX_OWNER_EMAIL: "nope" } as NodeJS.ProcessEnv)).toThrow(/PLEX_OWNER_EMAIL/);
  });
});
