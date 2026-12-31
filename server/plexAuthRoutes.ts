import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { appendSetCookie, readCookie, serializeCookie, type AuthHelpers } from "./auth.js";
import type { AuthStore, PendingPlexLogin } from "./authStore.js";
import type { PlexOAuthClient } from "./plexOAuth.js";

export const PLEX_LOGIN_COOKIE = "kf_plex_login";
const PLEX_LOGIN_TTL_MS = 10 * 60 * 1000;

export interface PlexAuthRouteOptions {
  store: AuthStore;
  auth: AuthHelpers;
  plex: PlexOAuthClient;
  ownerPlexAccountId?: number;
  ownerEmail?: string;
  appBaseUrl: string;
  cookieSecure: boolean;
}

export function registerPlexAuthRoutes(app: FastifyInstance, options: PlexAuthRouteOptions): void {
  const { store, auth, plex, ownerPlexAccountId, ownerEmail, appBaseUrl, cookieSecure } = options;

  function setLoginCookie(reply: FastifyReply, state: string, maxAgeSeconds: number): void {
    appendSetCookie(reply, serializeCookie(PLEX_LOGIN_COOKIE, state, { secure: cookieSecure, maxAgeSeconds }));
  }

  function clearPendingLogin(request: FastifyRequest, reply: FastifyReply): void {
    store.deletePlexLogin(readCookie(request, PLEX_LOGIN_COOKIE));
    setLoginCookie(reply, "", 0);
  }

  function pendingLogin(request: FastifyRequest, pinIdParam: unknown): PendingPlexLogin | null {
    const pending = store.getPlexLogin(readCookie(request, PLEX_LOGIN_COOKIE));
    if (!pending) return null;
    if (pinIdParam !== undefined && String(pinIdParam) !== String(pending.pinId)) return null;
    return pending;
  }

  function noStore(reply: FastifyReply): void {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
  }

  app.get<{ Querystring: { restart?: string } }>("/login", async (request, reply) => {
    noStore(reply);
    if (auth.getSessionUser(request)) {
      return reply.redirect("/", 303);
    }
    if (ownerPlexAccountId === undefined) {
      request.log.error("PLEX_OWNER_ACCOUNT_ID is not set; Plex sign-in is disabled.");
      return sendPage(reply, 503, "Sign-in unavailable", [
        "<h1>Sign-in is not configured</h1>",
        "<p>This KindleFlow server has no Plex owner configured, so nobody can sign in. Set <code>PLEX_OWNER_ACCOUNT_ID</code> and restart.</p>"
      ]);
    }
    if (request.query.restart === "1") {
      clearPendingLogin(request, reply);
      return reply.redirect("/login", 303);
    }

    let pending = pendingLogin(request, undefined);
    const resumed = Boolean(pending);
    if (!pending) {
      try {
        const pin = await plex.createPin();
        const state = store.createPlexLogin(pin, PLEX_LOGIN_TTL_MS);
        setLoginCookie(reply, state, PLEX_LOGIN_TTL_MS / 1000);
        pending = { pinId: pin.id, pinCode: pin.code, expiresAt: Date.now() + PLEX_LOGIN_TTL_MS };
      } catch (error) {
        request.log.warn({ err: errorSummary(error) }, "Could not start Plex authorization");
        return sendPage(reply, 503, "Plex sign-in unavailable", [
          "<h1>Plex sign-in unavailable</h1>",
          "<p>Could not reach Plex to start sign-in. Please try again shortly.</p>",
          '<p><a class="button" href="/login">Try again</a></p>'
        ]);
      }
    }

    const authUrl = plex.buildAuthUrl(pending.pinCode, `${appBaseUrl}/auth/plex/return`);
    const callbackUrl = `/auth/plex/callback?pin_id=${pending.pinId}`;
    const msRemaining = Math.max(0, pending.expiresAt - Date.now());
    return sendPage(reply, 200, "Sign in", [
      "<h1>KindleFlow</h1>",
      "<p>Sign in with the Plex account that owns this server.</p>",
      `<a id="plex-sign-in" class="button plex" href="${escapeHtml(authUrl)}" target="_blank" rel="noopener noreferrer">Sign in with Plex</a>`,
      '<p class="muted">Plex opens in a new window. After approving, return to this window.</p>',
      '<p id="status" role="status" class="muted"></p>',
      '<p><button type="button" id="continue">Continue</button> <a href="/login?restart=1">Start again</a></p>',
      `<noscript><p><a href="${escapeHtml(callbackUrl)}">Finish sign-in after approving in Plex</a></p></noscript>`,
      `<script>${loginScript(pending.pinId, msRemaining, resumed)}</script>`
    ]);
  });

  app.get("/auth/plex/return", async (_request, reply) => {
    noStore(reply);
    return sendPage(reply, 200, "Return to KindleFlow", [
      "<h1>Return to KindleFlow</h1>",
      "<p>Plex sign-in is approved. Close this tab and return to the KindleFlow window where you started; it will finish signing you in.</p>",
      '<p><a href="/login">Start a new sign-in in this browser</a></p>'
    ]);
  });

  app.get<{ Querystring: { pin_id?: string } }>("/auth/plex/status", async (request, reply) => {
    noStore(reply);
    if (auth.getSessionUser(request)) return { status: "complete" };
    const pending = pendingLogin(request, request.query.pin_id ?? "");
    if (!pending) return reply.code(400).send({ status: "expired" });
    try {
      const claimed = await plex.checkPin({ id: pending.pinId, code: pending.pinCode });
      return { status: claimed ? "ready" : "pending" };
    } catch (error) {
      request.log.warn({ err: errorSummary(error) }, "Could not check Plex authorization");
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  app.get<{ Querystring: { pin_id?: string } }>("/auth/plex/callback", async (request, reply) => {
    noStore(reply);
    const pending = pendingLogin(request, request.query.pin_id ?? "");
    clearPendingLogin(request, reply);
    if (!pending) {
      return sendPage(reply, 400, "Sign-in expired", [
        "<h1>Sign-in expired</h1>",
        "<p>This sign-in attempt expired or was already used.</p>",
        '<p><a class="button" href="/login">Start again</a></p>'
      ]);
    }
    if (ownerPlexAccountId === undefined) {
      return sendPage(reply, 503, "Sign-in unavailable", ["<h1>Sign-in is not configured</h1>"]);
    }

    let account;
    try {
      const claimed = await plex.checkPin({ id: pending.pinId, code: pending.pinCode });
      if (!claimed) {
        return sendPage(reply, 400, "Not approved", [
          "<h1>Plex has not approved this sign-in</h1>",
          "<p>Approve KindleFlow in Plex first, then try again.</p>",
          '<p><a class="button" href="/login">Start again</a></p>'
        ]);
      }
      account = await plex.getAccount(claimed.authToken);
    } catch (error) {
      request.log.warn({ err: errorSummary(error) }, "Plex sign-in verification failed");
      return sendPage(reply, 502, "Plex sign-in failed", [
        "<h1>Plex sign-in failed</h1>",
        "<p>KindleFlow could not verify your Plex account. Please try again.</p>",
        '<p><a class="button" href="/login">Start again</a></p>'
      ]);
    }

    if (account.plexAccountId !== ownerPlexAccountId) {
      request.log.warn({ plexAccountId: account.plexAccountId }, "Rejected Plex sign-in from a non-owner account");
      return sendPage(reply, 403, "Access denied", [
        "<h1>Access denied</h1>",
        `<p>You are signed in to Plex as <strong>${escapeHtml(account.username)}</strong>, but this KindleFlow server only admits the owner of its Plex server.</p>`,
        '<p><a href="https://app.plex.tv/" target="_blank" rel="noopener noreferrer">Switch Plex account</a>, then <a href="/login">try again</a>.</p>'
      ]);
    }

    const linked = store.linkPlexOwnerAccount({
      plexAccountId: account.plexAccountId,
      plexEmail: account.email,
      fallbackEmail: ownerEmail,
      displayName: account.username
    });
    if (!linked.ok) {
      request.log.error(
        "Verified Plex owner has no KindleFlow account to link: no unlinked user matches the Plex email or PLEX_OWNER_EMAIL."
      );
      return sendPage(reply, 403, "No account to link", [
        "<h1>No KindleFlow account to link</h1>",
        "<p>Your Plex owner account was verified, but no existing KindleFlow account matches its email. Set <code>PLEX_OWNER_EMAIL</code> to the email of the KindleFlow account to use, restart, and try again.</p>"
      ]);
    }
    request.log.info({ linkedVia: linked.linkedVia }, "Plex owner signed in");

    auth.startSession(reply, linked.userId);
    return reply.redirect("/", 303);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    reply.header("cache-control", "no-store");
    auth.endSession(request, reply);
    return { loggedOut: true };
  });
}

function sendPage(reply: FastifyReply, statusCode: number, title: string, body: string[]) {
  return reply
    .code(statusCode)
    .type("text/html; charset=utf-8")
    .send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · KindleFlow</title>
<link rel="icon" href="/logo.svg">
<link rel="manifest" href="/manifest.webmanifest">
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#f6f4ef;color:#1f2933}
main{max-width:26rem;margin:1.5rem;padding:2rem;background:#fff;border-radius:16px;box-shadow:0 8px 30px rgba(0,0,0,.08);text-align:center}
h1{font-size:1.4rem;margin:0 0 .75rem}.muted{color:#5f6b7a;font-size:.95rem}
.button,button{display:inline-block;padding:.7rem 1.2rem;border-radius:10px;border:0;font:inherit;font-weight:600;cursor:pointer;text-decoration:none;background:#1f2933;color:#fff;min-height:44px;box-sizing:border-box}
.plex{background:#e5a00d;color:#1a1205}
</style>
</head>
<body><main>
${body.join("\n")}
</main></body>
</html>`);
}

function loginScript(pinId: number, msRemaining: number, resumed: boolean): string {
  return `(function () {
  var started = ${resumed}, checking = false, stopped = false, timer;
  var status = document.getElementById("status");
  var deadline = Date.now() + ${msRemaining};
  async function check() {
    if (!started || stopped || checking || document.hidden) return;
    clearTimeout(timer);
    if (Date.now() >= deadline) { stopped = true; status.textContent = "This sign-in expired. Start again."; return; }
    checking = true;
    try {
      var response = await fetch("/auth/plex/status?pin_id=${pinId}", { cache: "no-store", credentials: "same-origin" });
      if (!response.ok) {
        stopped = true;
        status.textContent = response.status === 400 ? "This sign-in expired. Start again." : "Plex is unavailable. Start again.";
        return;
      }
      var result = await response.json();
      if (result.status === "complete") { stopped = true; location.replace("/"); }
      else if (result.status === "ready") { stopped = true; location.replace("/auth/plex/callback?pin_id=${pinId}"); }
      else { status.textContent = "Waiting for Plex approval..."; }
    } catch (error) {
      status.textContent = "Could not reach KindleFlow. Check your connection.";
    } finally {
      checking = false;
      if (!stopped) timer = setTimeout(check, 2000);
    }
  }
  document.getElementById("plex-sign-in").addEventListener("click", function () { started = true; setTimeout(check, 1000); });
  document.getElementById("continue").addEventListener("click", function () { started = true; check(); });
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  check();
})();`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
