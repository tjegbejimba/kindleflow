import { z } from "zod";

const PLEX_TIMEOUT_MS = 10_000;

const pinSchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  code: z.string().trim().min(1)
});

const pinStatusSchema = z.object({
  authToken: z.string().nullable().optional()
});

// Managed/restricted and guest profiles cannot own a server, so only full accounts are accepted.
const accountSchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  username: z.string().trim().min(1),
  email: z.string().email(),
  restricted: z.literal(false).optional(),
  guest: z.literal(false).optional()
});

export interface PlexPin {
  id: number;
  code: string;
}

export interface PlexAccount {
  plexAccountId: number;
  username: string;
  email: string;
}

export interface PlexOAuthClient {
  createPin(): Promise<PlexPin>;
  /** Single, non-polling check. Returns null while the PIN is unclaimed; throws on provider failure. */
  checkPin(pin: PlexPin): Promise<{ authToken: string } | null>;
  getAccount(authToken: string): Promise<PlexAccount>;
  buildAuthUrl(pinCode: string, forwardUrl?: string): string;
}

export interface PlexOAuthConfig {
  clientIdentifier: string;
  product?: string;
  version?: string;
  fetch?: typeof fetch;
}

export function createPlexOAuthClient(config: PlexOAuthConfig): PlexOAuthClient {
  const fetchFn = config.fetch ?? fetch;
  const product = config.product ?? "KindleFlow";
  const version = config.version ?? "1.0";
  const deviceHeaders = {
    "X-Plex-Client-Identifier": config.clientIdentifier,
    "X-Plex-Product": product,
    "X-Plex-Version": version,
    "X-Plex-Platform": "Web",
    "X-Plex-Device": product,
    Accept: "application/json"
  };

  return {
    async createPin() {
      const response = await fetchFn("https://plex.tv/api/v2/pins", {
        method: "POST",
        headers: { ...deviceHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ strong: true }),
        signal: AbortSignal.timeout(PLEX_TIMEOUT_MS)
      });
      if (!response.ok) {
        throw new Error(`Plex PIN creation failed with HTTP ${response.status}.`);
      }
      const parsed = pinSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        throw new Error("Plex PIN response was invalid.");
      }
      return parsed.data;
    },

    async checkPin(pin) {
      const response = await fetchFn(`https://plex.tv/api/v2/pins/${pin.id}?code=${encodeURIComponent(pin.code)}`, {
        method: "GET",
        headers: deviceHeaders,
        signal: AbortSignal.timeout(PLEX_TIMEOUT_MS)
      });
      if (response.status === 404 || response.status === 410 || response.status === 422) {
        return null;
      }
      if (!response.ok) {
        throw new Error(`Plex PIN check failed with HTTP ${response.status}.`);
      }
      const parsed = pinStatusSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        throw new Error("Plex PIN status response was invalid.");
      }
      return parsed.data.authToken ? { authToken: parsed.data.authToken } : null;
    },

    async getAccount(authToken) {
      // Identity lookup intentionally omits device-advertising headers; only the
      // client identifier and the token (as a header, never in the URL) are sent.
      const response = await fetchFn("https://plex.tv/api/v2/user", {
        method: "GET",
        headers: {
          "X-Plex-Client-Identifier": config.clientIdentifier,
          "X-Plex-Token": authToken,
          Accept: "application/json"
        },
        signal: AbortSignal.timeout(PLEX_TIMEOUT_MS)
      });
      if (!response.ok) {
        throw new Error(`Plex account lookup failed with HTTP ${response.status}.`);
      }
      const parsed = accountSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        throw new Error("Plex account identity is invalid or is a managed/guest profile.");
      }
      return { plexAccountId: parsed.data.id, username: parsed.data.username, email: parsed.data.email };
    },

    buildAuthUrl(pinCode, forwardUrl) {
      const params: Record<string, string> = {
        clientID: config.clientIdentifier,
        code: pinCode,
        "context[device][product]": product,
        "context[device][version]": version,
        "context[device][platform]": "Web",
        "context[device][device]": product,
        "context[device][deviceName]": product,
        "context[device][model]": product,
        "context[device][layout]": "desktop"
      };
      if (forwardUrl) {
        params.forwardUrl = forwardUrl;
      }
      const encoded = Object.entries(params)
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join("&");
      return `https://app.plex.tv/auth#!?${encoded}`;
    }
  };
}
