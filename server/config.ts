import { createHash } from "node:crypto";
import path from "node:path";
import { parseAdditionalCookieHosts, type SubstackAuthConfig } from "./substackAuth.js";

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  appBaseUrl: string;
  authDevBypass: boolean;
  authDevEmail: string;
  plexOwnerAccountId?: number;
  plexOwnerEmail?: string;
  plexClientIdentifier: string;
  cookieSecure: boolean;
  sessionTtlDays: number;
  substackAuth?: SubstackAuthConfig;
  smtp?: SmtpConfig;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const smtp = loadSmtpConfig(env);
  const authDevBypass = env.AUTH_DEV_BYPASS === "true";
  const nodeEnv = env.NODE_ENV;

  if (authDevBypass && nodeEnv === "production") {
    throw new Error(
      "AUTH_DEV_BYPASS=true is not allowed when NODE_ENV=production. " +
        "Unset AUTH_DEV_BYPASS or run in development/test."
    );
  }

  const authDevEmail = (env.AUTH_DEV_EMAIL ?? "dev@kindleflow.local").trim();
  if (authDevBypass && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(authDevEmail)) {
    throw new Error("AUTH_DEV_EMAIL must be a valid email when AUTH_DEV_BYPASS=true.");
  }

  const appBaseUrl = (env.APP_BASE_URL ?? `http://localhost:${env.PORT ?? 3000}`).replace(/\/$/, "");

  return {
    host: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? 3000),
    dataDir: path.resolve(env.DATA_DIR ?? "data"),
    dbPath: path.resolve(env.DB_PATH ?? path.join(env.DATA_DIR ?? "data", "kindleflow.sqlite")),
    appBaseUrl,
    authDevBypass,
    authDevEmail,
    plexOwnerAccountId: parsePlexAccountId(env.PLEX_OWNER_ACCOUNT_ID),
    plexOwnerEmail: parseOptionalEmail(env.PLEX_OWNER_EMAIL, "PLEX_OWNER_EMAIL"),
    plexClientIdentifier:
      env.PLEX_CLIENT_IDENTIFIER?.trim() ||
      `kindleflow-${createHash("sha256").update(appBaseUrl).digest("hex").slice(0, 24)}`,
    cookieSecure: parseCookieSecure(env.COOKIE_SECURE, appBaseUrl),
    sessionTtlDays: parsePositiveInteger(env.SESSION_TTL_DAYS, 180),
    substackAuth: loadSubstackAuthConfig(env),
    smtp
  };
}

export function isAuthDevBypassActive(config: AppConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!config.authDevBypass) return false;
  return env.NODE_ENV === "development" || env.NODE_ENV === "test";
}

export function isEmailDeliveryEnabled(config: AppConfig): boolean {
  return Boolean(config.smtp);
}

function loadSmtpConfig(env: NodeJS.ProcessEnv): SmtpConfig | undefined {
  const host = env.SMTP_HOST;
  const from = env.SMTP_FROM;

  if (!host || !from) {
    return undefined;
  }

  return {
    host,
    port: Number(env.SMTP_PORT ?? 587),
    secure: env.SMTP_SECURE === "true",
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from
  };
}

function loadSubstackAuthConfig(env: NodeJS.ProcessEnv): SubstackAuthConfig | undefined {
  const cookie = env.SUBSTACK_COOKIE?.trim();
  if (!cookie) {
    return undefined;
  }

  return {
    cookie,
    additionalCookieHosts: parseAdditionalCookieHosts(env.SUBSTACK_COOKIE_HOSTS)
  };
}

function parsePlexAccountId(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!/^[1-9]\d*$/.test(trimmed) || !Number.isSafeInteger(parsed)) {
    throw new Error("PLEX_OWNER_ACCOUNT_ID must be the numeric plex.tv account ID of the Plex server owner.");
  }
  return parsed;
}

function parseOptionalEmail(value: string | undefined, name: string): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    throw new Error(`${name} must be a valid email address.`);
  }
  return trimmed;
}

function parseCookieSecure(value: string | undefined, appBaseUrl: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  return appBaseUrl.startsWith("https://");
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
