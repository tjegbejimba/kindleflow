import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface UserProfile {
  id: string;
  email: string;
  displayName?: string;
  verified: boolean;
  kindleEmail?: string;
  autoSendToKindle: boolean;
  subscriptionRetentionDays: number;
}

export interface LibraryItem {
  id: string;
  userId: string;
  type: "article" | "subscription_post" | "uploaded_file";
  subscriptionId?: string;
  title: string;
  sourceUrl?: string;
  filename: string;
  mimeType: LibraryItemMimeType;
  createdAt: string;
}

export type LibraryItemMimeType = "application/epub+zip" | "application/pdf";

export interface LibraryItemInput {
  type: "article" | "subscription_post" | "uploaded_file";
  subscriptionId?: string;
  title: string;
  sourceUrl?: string;
  filename: string;
  mimeType: LibraryItemMimeType;
}

export interface TemporaryFile {
  id: string;
  userId: string;
  sourceLibraryItemId: string;
  filename: string;
  mimeType: LibraryItemMimeType;
  createdAt: string;
  expiresAt: string;
}

export interface TemporaryFileInput {
  userId: string;
  sourceLibraryItemId: string;
  filename: string;
  mimeType: LibraryItemMimeType;
  retentionHours: number;
}

export interface KindleDelivery {
  id: string;
  userId: string;
  batchId?: string;
  libraryItemId?: string;
  title: string;
  filename: string;
  kindleEmail: string;
  trigger: "auto" | "manual" | "subscription" | "test" | "retry" | "upload";
  status: "pending" | "sent" | "failed";
  attempts: number;
  messageId?: string;
  response?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KindleDeliveryInput {
  batchId?: string;
  libraryItemId?: string;
  title: string;
  filename: string;
  kindleEmail: string;
  trigger: KindleDelivery["trigger"];
}

export interface LibrarySubscription {
  id: string;
  title: string;
  itemCount: number;
}

export interface SubscriptionRecord {
  id: string;
  userId: string;
  feedUrl: string;
  sourceUrl: string;
  title: string;
  status: "active" | "paused";
  lastCheckedAt?: string;
}

export interface SubscriptionInput {
  feedUrl: string;
  sourceUrl: string;
  title: string;
}

export interface SubscriptionWithUser extends SubscriptionRecord {
  userEmail: string;
  kindleEmail?: string;
  autoSendToKindle: boolean;
  subscriptionRetentionDays: number;
}

export interface ApiTokenRecord {
  id: string;
  userId: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface CreatedApiToken extends ApiTokenRecord {
  token: string;
}

export interface RecentLibraryItem extends LibraryItem {
  latestDelivery: {
    id: string;
    /** Aggregate over every Kindle in the latest send: failed if any failed, pending if any pending. */
    status: KindleDelivery["status"];
    updatedAt: string;
    sentCount: number;
    totalCount: number;
  } | null;
}

export interface KindleDevice {
  id: string;
  userId: string;
  name: string;
  email: string;
  sendByDefault: boolean;
  isPrimary: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface KindleDeviceInput {
  name: string;
  email: string;
  sendByDefault?: boolean;
}

export const MAX_KINDLE_DEVICES = 10;
export const MAX_KINDLE_DEVICE_NAME_LENGTH = 60;

export const API_TOKEN_PREFIX = "kf_pat_";

export type PlexOwnerLinkVia = "plex-account-id" | "plex-email" | "owner-email" | "created";

export type PlexOwnerLinkResult =
  | { ok: true; userId: string; linkedVia: PlexOwnerLinkVia }
  | { ok: false; reason: "no-link-target" };

export interface PendingPlexLogin {
  pinId: number;
  pinCode: string;
  expiresAt: number;
}

export class AuthStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  getOrCreateUserByEmail(emailInput: string, displayNameInput?: string | null): UserProfile {
    const email = normalizeEmail(emailInput);
    const displayName = normalizeDisplayName(displayNameInput);

    // Race-safe: INSERT OR IGNORE then SELECT.
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO users (id, email, display_name, verified_at, auto_send_to_kindle, created_at)
         VALUES (?, ?, ?, datetime('now'), 1, datetime('now'))`
      )
      .run(id, email, displayName);

    // If a display name was supplied and the existing row has none, set it (don't overwrite).
    if (displayName) {
      this.db
        .prepare(
          `UPDATE users SET display_name = ?, updated_at = datetime('now')
           WHERE email = ? AND (display_name IS NULL OR display_name = '')`
        )
        .run(displayName, email);
    }

    const user = this.findUserProfileByEmail(email);
    if (!user) {
      throw new Error("Failed to resolve user after JIT provisioning.");
    }
    return user;
  }

  /**
   * Resolves the local account for the verified Plex server owner, binding the
   * Plex account ID on first sign-in. Never creates an account while other
   * users exist, so the owner's existing library is never orphaned.
   */
  linkPlexOwnerAccount(input: {
    plexAccountId: number;
    plexEmail: string;
    fallbackEmail?: string;
    displayName?: string | null;
  }): PlexOwnerLinkResult {
    let result = { ok: false, reason: "no-link-target" } as PlexOwnerLinkResult;
    this.transaction(() => {
      const bound = this.findUserIdByPlexAccountId(input.plexAccountId);
      if (bound) {
        result = { ok: true, userId: bound, linkedVia: "plex-account-id" };
        return;
      }

      const candidates: [string | undefined, PlexOwnerLinkVia][] = [
        [input.plexEmail, "plex-email"],
        [input.fallbackEmail, "owner-email"]
      ];
      for (const [candidateEmail, linkedVia] of candidates) {
        const email = normalizeLookupEmail(candidateEmail);
        if (!email) continue;
        const row = this.db.prepare("SELECT id, plex_account_id AS plexAccountId FROM users WHERE email = ?").get(email) as
          | { id: string; plexAccountId: number | null }
          | undefined;
        if (row && row.plexAccountId === null) {
          this.db
            .prepare("UPDATE users SET plex_account_id = ?, updated_at = datetime('now') WHERE id = ? AND plex_account_id IS NULL")
            .run(input.plexAccountId, row.id);
          result = { ok: true, userId: row.id, linkedVia };
          return;
        }
      }

      const { count } = this.db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
      const email = normalizeLookupEmail(input.plexEmail);
      if (count === 0 && email) {
        const id = randomUUID();
        this.db
          .prepare(
            `INSERT INTO users (id, email, verified_at, auto_send_to_kindle, plex_account_id, created_at)
             VALUES (?, ?, datetime('now'), 1, ?, datetime('now'))`
          )
          .run(id, email, input.plexAccountId);
        result = { ok: true, userId: id, linkedVia: "created" };
      }
    });

    if (!result.ok) return result;
    const displayName = normalizeDisplayName(input.displayName);
    if (displayName) {
      this.db
        .prepare(
          `UPDATE users SET display_name = ?, updated_at = datetime('now')
           WHERE id = ? AND (display_name IS NULL OR display_name = '')`
        )
        .run(displayName, result.userId);
    }
    return result;
  }

  getPlexAccountId(userId: string): number | null {
    const row = this.db.prepare("SELECT plex_account_id AS plexAccountId FROM users WHERE id = ?").get(userId) as
      | { plexAccountId: number | null }
      | undefined;
    return row?.plexAccountId ?? null;
  }

  createSession(userId: string, ttlMs: number): string {
    const now = Date.now();
    const token = randomToken();
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    this.db
      .prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, datetime('now'))")
      .run(randomUUID(), userId, hashToken(token), now + ttlMs);
    return token;
  }

  /**
   * Returns the session's user only while it is still bound to the configured
   * Plex owner, so changing or removing the owner revokes existing sessions.
   */
  getUserBySession(token: string | undefined, ownerPlexAccountId: number | undefined): UserProfile | null {
    if (!token || ownerPlexAccountId === undefined) return null;
    const row = this.db
      .prepare(
        `SELECT users.id, users.email, users.display_name AS displayName, users.verified_at AS verifiedAt,
                users.kindle_email AS kindleEmail, users.auto_send_to_kindle AS autoSendToKindle,
                users.subscription_retention_days AS subscriptionRetentionDays
         FROM sessions
         JOIN users ON users.id = sessions.user_id
         WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.plex_account_id = ?`
      )
      .get(hashToken(token), Date.now(), ownerPlexAccountId) as
      | {
          id: string;
          email: string;
          displayName?: string;
          verifiedAt?: string;
          kindleEmail?: string;
          autoSendToKindle: number;
          subscriptionRetentionDays: number;
        }
      | undefined;
    return row ? toUserProfile(row) : null;
  }

  refreshSession(token: string, ttlMs: number): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ? AND expires_at > ?")
      .run(now + ttlMs, hashToken(token), now);
  }

  destroySession(token: string | undefined): void {
    if (!token) return;
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  }

  createPlexLogin(pin: { id: number; code: string }, ttlMs: number): string {
    const now = Date.now();
    const state = randomToken();
    this.db.prepare("DELETE FROM plex_logins WHERE expires_at <= ?").run(now);
    this.db
      .prepare("INSERT INTO plex_logins (state_hash, pin_id, pin_code, expires_at, created_at) VALUES (?, ?, ?, ?, datetime('now'))")
      .run(hashToken(state), pin.id, pin.code, now + ttlMs);
    return state;
  }

  getPlexLogin(state: string | undefined): PendingPlexLogin | null {
    if (!state) return null;
    const row = this.db
      .prepare("SELECT pin_id AS pinId, pin_code AS pinCode, expires_at AS expiresAt FROM plex_logins WHERE state_hash = ? AND expires_at > ?")
      .get(hashToken(state), Date.now()) as PendingPlexLogin | undefined;
    return row ?? null;
  }

  deletePlexLogin(state: string | undefined): void {
    if (!state) return;
    this.db.prepare("DELETE FROM plex_logins WHERE state_hash = ?").run(hashToken(state));
  }

  private findUserIdByPlexAccountId(plexAccountId: number): string | null {
    const row = this.db.prepare("SELECT id FROM users WHERE plex_account_id = ?").get(plexAccountId) as
      | { id: string }
      | undefined;
    return row?.id ?? null;
  }

  private findUserProfileByEmail(email: string): UserProfile | null {
    const row = this.db
      .prepare(
        `SELECT id, email, display_name AS displayName, verified_at AS verifiedAt, kindle_email AS kindleEmail,
                auto_send_to_kindle AS autoSendToKindle,
                subscription_retention_days AS subscriptionRetentionDays
         FROM users WHERE email = ?`
      )
      .get(email) as
      | {
          id: string;
          email: string;
          displayName?: string;
          verifiedAt?: string;
          kindleEmail?: string;
          autoSendToKindle: number;
          subscriptionRetentionDays: number;
        }
      | undefined;
    return row ? toUserProfile(row) : null;
  }

  updateUserProfile(
    userId: string,
    profile: { kindleEmail?: string | null; autoSendToKindle?: boolean; subscriptionRetentionDays?: number }
  ): UserProfile {
    if (profile.kindleEmail !== undefined) {
      const kindleEmail = normalizeOptionalEmail(profile.kindleEmail);
      this.transaction(() => {
        if (kindleEmail) {
          this.applyLegacyKindleEmail(userId, kindleEmail);
        } else {
          this.db.prepare("DELETE FROM kindle_devices WHERE user_id = ?").run(userId);
          this.syncKindleDevices(userId);
        }
      });
    }

    if (profile.autoSendToKindle !== undefined) {
      this.db
        .prepare("UPDATE users SET auto_send_to_kindle = ?, updated_at = datetime('now') WHERE id = ?")
        .run(profile.autoSendToKindle ? 1 : 0, userId);
    }

    if (profile.subscriptionRetentionDays !== undefined) {
      this.db
        .prepare("UPDATE users SET subscription_retention_days = ?, updated_at = datetime('now') WHERE id = ?")
        .run(clampRetentionDays(profile.subscriptionRetentionDays), userId);
    }

    const user = this.getUserById(userId);
    if (!user) {
      throw new Error("User not found.");
    }
    return user;
  }

  getUserById(userId: string): UserProfile | null {
    const row = this.db
      .prepare(
        `SELECT id, email, display_name AS displayName, verified_at AS verifiedAt, kindle_email AS kindleEmail,
                auto_send_to_kindle AS autoSendToKindle,
                subscription_retention_days AS subscriptionRetentionDays
         FROM users WHERE id = ?`
      )
      .get(userId) as
      | {
          id: string;
          email: string;
          displayName?: string;
          verifiedAt?: string;
          kindleEmail?: string;
          autoSendToKindle: number;
          subscription_retention_days?: number;
          subscriptionRetentionDays: number;
        }
      | undefined;
    return row ? toUserProfile(row) : null;
  }

  addSubscription(userId: string, input: SubscriptionInput): SubscriptionRecord {
    const existing = this.db
      .prepare("SELECT * FROM subscriptions WHERE user_id = ? AND feed_url = ?")
      .get(userId, input.feedUrl) as DbSubscription | undefined;

    if (existing) {
      return toSubscription(existing);
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO subscriptions (id, user_id, feed_url, source_url, title, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', datetime('now'))`
      )
      .run(id, userId, input.feedUrl, input.sourceUrl, input.title);

    return this.getSubscription(id)!;
  }

  listSubscriptions(userId: string): SubscriptionRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC")
        .all(userId) as unknown as DbSubscription[]
    ).map(toSubscription);
  }

  listActiveSubscriptionsWithUsers(): SubscriptionWithUser[] {
    return (
      this.db
        .prepare(
          `SELECT subscriptions.*, users.email AS user_email, users.kindle_email AS kindle_email,
                  users.auto_send_to_kindle AS auto_send_to_kindle,
                  users.subscription_retention_days AS subscription_retention_days
           FROM subscriptions
           JOIN users ON users.id = subscriptions.user_id
           WHERE subscriptions.status = 'active'`
        )
        .all() as unknown as (DbSubscription & {
          user_email: string;
          kindle_email?: string;
          auto_send_to_kindle: number;
          subscription_retention_days: number;
        })[]
    ).map((row) => ({
      ...toSubscription(row),
      userEmail: row.user_email,
      kindleEmail: row.kindle_email || undefined,
      autoSendToKindle: row.auto_send_to_kindle === 1,
      subscriptionRetentionDays: row.subscription_retention_days
    }));
  }

  markSubscriptionChecked(subscriptionId: string): void {
    this.db.prepare("UPDATE subscriptions SET last_checked_at = datetime('now') WHERE id = ?").run(subscriptionId);
  }

  hasDeliveredPost(subscriptionId: string, postUrl: string, postGuid?: string): boolean {
    const row = this.db
      .prepare(
        `SELECT id FROM delivered_posts
         WHERE subscription_id = ? AND (post_url = ? OR (? IS NOT NULL AND post_guid = ?))
         LIMIT 1`
      )
      .get(subscriptionId, postUrl, postGuid ?? null, postGuid ?? null);
    return Boolean(row);
  }

  markPostDelivered(subscriptionId: string, post: { url: string; guid?: string; title: string; filename?: string }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO delivered_posts (id, subscription_id, post_url, post_guid, title, filename, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(randomUUID(), subscriptionId, post.url, post.guid ?? null, post.title, post.filename ?? null);
  }

  createApiToken(userId: string, name: string): CreatedApiToken {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("Token name is required.");
    }
    if (trimmed.length > 100) {
      throw new Error("Token name must be 100 characters or fewer.");
    }
    const id = randomUUID();
    const token = `${API_TOKEN_PREFIX}${randomToken()}`;
    this.db
      .prepare(
        "INSERT INTO api_tokens (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, datetime('now'))"
      )
      .run(id, userId, trimmed, hashToken(token));
    const record = this.getApiTokenById(userId, id);
    if (!record) {
      throw new Error("Token creation failed.");
    }
    return { ...record, token };
  }

  listApiTokens(userId: string): ApiTokenRecord[] {
    return (
      this.db
        .prepare(
          `SELECT id, user_id AS userId, name, created_at AS createdAt, last_used_at AS lastUsedAt
           FROM api_tokens
           WHERE user_id = ? AND revoked_at IS NULL
           ORDER BY created_at DESC`
        )
        .all(userId) as unknown as ApiTokenRecord[]
    );
  }

  revokeApiToken(userId: string, tokenId: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE api_tokens SET revoked_at = datetime('now') WHERE id = ? AND user_id = ? AND revoked_at IS NULL"
      )
      .run(tokenId, userId);
    return result.changes > 0;
  }

  getUserByApiToken(token: string | undefined): UserProfile | null {
    if (!token || !token.startsWith(API_TOKEN_PREFIX)) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT users.id, users.email, users.display_name AS displayName, users.verified_at AS verifiedAt, users.kindle_email AS kindleEmail,
                users.auto_send_to_kindle AS autoSendToKindle,
                users.subscription_retention_days AS subscriptionRetentionDays
         FROM api_tokens
         JOIN users ON users.id = api_tokens.user_id
         WHERE api_tokens.token_hash = ? AND api_tokens.revoked_at IS NULL`
      )
      .get(hashToken(token)) as
      | {
          id: string;
          email: string;
          displayName?: string;
          verifiedAt?: string;
          kindleEmail?: string;
          autoSendToKindle: number;
          subscriptionRetentionDays: number;
        }
      | undefined;
    return row ? toUserProfile(row) : null;
  }

  touchApiToken(token: string): void {
    if (!token || !token.startsWith(API_TOKEN_PREFIX)) {
      return;
    }
    this.db
      .prepare("UPDATE api_tokens SET last_used_at = datetime('now') WHERE token_hash = ? AND revoked_at IS NULL")
      .run(hashToken(token));
  }

  private getApiTokenById(userId: string, id: string): ApiTokenRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, user_id AS userId, name, created_at AS createdAt, last_used_at AS lastUsedAt
         FROM api_tokens WHERE id = ? AND user_id = ? AND revoked_at IS NULL`
      )
      .get(id, userId) as ApiTokenRecord | undefined;
    return row ?? null;
  }

  listKindleDevices(userId: string): KindleDevice[] {
    return (
      this.db
        .prepare("SELECT * FROM kindle_devices WHERE user_id = ? ORDER BY created_at ASC, rowid ASC")
        .all(userId) as unknown as DbKindleDevice[]
    ).map(toKindleDevice);
  }

  getKindleDevice(userId: string, deviceId: string): KindleDevice | null {
    const row = this.db
      .prepare("SELECT * FROM kindle_devices WHERE user_id = ? AND id = ?")
      .get(userId, deviceId) as DbKindleDevice | undefined;
    return row ? toKindleDevice(row) : null;
  }

  addKindleDevice(userId: string, input: KindleDeviceInput): KindleDevice {
    const name = normalizeDeviceName(input.name);
    const email = normalizeDeviceEmail(input.email);
    const id = randomUUID();
    this.transaction(() => {
      const devices = this.listKindleDevices(userId);
      if (devices.length >= MAX_KINDLE_DEVICES) {
        throw badRequest(`You can add up to ${MAX_KINDLE_DEVICES} Kindles.`);
      }
      this.assertDeviceUnique(devices, { name, email });
      const sendByDefault = devices.length === 0 ? true : input.sendByDefault ?? true;
      this.db
        .prepare(
          `INSERT INTO kindle_devices (id, user_id, name, email, send_by_default, is_primary, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
        )
        .run(id, userId, name, email, sendByDefault ? 1 : 0, devices.length === 0 ? 1 : 0);
      this.syncKindleDevices(userId);
    });
    return this.getKindleDevice(userId, id)!;
  }

  updateKindleDevice(
    userId: string,
    deviceId: string,
    patch: { name?: string; email?: string; sendByDefault?: boolean }
  ): KindleDevice {
    this.transaction(() => {
      const devices = this.listKindleDevices(userId);
      const device = devices.find((candidate) => candidate.id === deviceId);
      if (!device) {
        throw Object.assign(new Error("Kindle not found."), { statusCode: 404 });
      }
      const others = devices.filter((candidate) => candidate.id !== deviceId);
      const name = patch.name === undefined ? device.name : normalizeDeviceName(patch.name);
      const email = patch.email === undefined ? device.email : normalizeDeviceEmail(patch.email);
      this.assertDeviceUnique(others, { name, email });
      const sendByDefault = patch.sendByDefault ?? device.sendByDefault;
      if (!sendByDefault && !others.some((candidate) => candidate.sendByDefault)) {
        throw badRequest("At least one Kindle must stay selected for automatic sends.");
      }
      this.db
        .prepare(
          `UPDATE kindle_devices SET name = ?, email = ?, send_by_default = ?, updated_at = datetime('now')
           WHERE id = ? AND user_id = ?`
        )
        .run(name, email, sendByDefault ? 1 : 0, deviceId, userId);
      this.syncKindleDevices(userId);
    });
    return this.getKindleDevice(userId, deviceId)!;
  }

  deleteKindleDevice(userId: string, deviceId: string): boolean {
    let deleted = false;
    this.transaction(() => {
      const result = this.db.prepare("DELETE FROM kindle_devices WHERE id = ? AND user_id = ?").run(deviceId, userId);
      deleted = result.changes > 0;
      if (deleted) {
        this.syncKindleDevices(userId);
      }
    });
    return deleted;
  }

  /**
   * Resolves the Kindles a send should go to. With no selectors, returns the
   * send-by-default devices. Selectors match device id, then email, then name
   * (case-insensitive).
   */
  resolveKindleTargets(userId: string, selectors?: readonly string[]): KindleDevice[] {
    const devices = this.listKindleDevices(userId);
    const cleaned = (selectors ?? []).map((selector) => selector.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      return devices.filter((device) => device.sendByDefault);
    }
    const selected = new Set<string>();
    for (const selector of cleaned) {
      const lowered = selector.toLowerCase();
      const match =
        devices.find((device) => device.id === selector) ??
        devices.find((device) => device.email === lowered) ??
        devices.find((device) => device.name.toLowerCase() === lowered);
      if (!match) {
        throw badRequest(`Unknown Kindle "${selector}".`);
      }
      selected.add(match.id);
    }
    return devices.filter((device) => selected.has(device.id));
  }

  getLibraryItemForUserBySourceUrl(userId: string, sourceUrl: string): LibraryItem | null {
    const row = this.db
      .prepare(
        "SELECT * FROM library_items WHERE user_id = ? AND source_url = ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
      )
      .get(userId, sourceUrl) as DbLibraryItem | undefined;
    return row ? toLibraryItem(row) : null;
  }

  listRecentLibraryItemsWithDelivery(userId: string, limit = 25): RecentLibraryItem[] {
    const rows = this.db
      .prepare(
        `SELECT library_items.*,
                latest_delivery.id AS delivery_id,
                latest_delivery.status AS delivery_status,
                latest_delivery.updated_at AS delivery_updated_at,
                latest_delivery.batch_id AS delivery_batch_id
         FROM library_items
         LEFT JOIN (
           SELECT kindle_deliveries.*
           FROM kindle_deliveries
           JOIN (
             SELECT library_item_id, MAX(rowid) AS max_rowid
             FROM kindle_deliveries
             WHERE user_id = ? AND library_item_id IS NOT NULL
             GROUP BY library_item_id
           ) latest ON latest.library_item_id = kindle_deliveries.library_item_id
                  AND latest.max_rowid = kindle_deliveries.rowid
         ) latest_delivery ON latest_delivery.library_item_id = library_items.id
         WHERE library_items.user_id = ?
         ORDER BY library_items.created_at DESC, library_items.rowid DESC
         LIMIT ?`
      )
      .all(userId, userId, limit) as unknown as (DbLibraryItem & {
        delivery_id?: string;
        delivery_status?: KindleDelivery["status"];
        delivery_updated_at?: string;
        delivery_batch_id?: string | null;
      })[];

    const batchStatement = this.db.prepare(
      "SELECT status, updated_at AS updatedAt FROM kindle_deliveries WHERE user_id = ? AND batch_id = ?"
    );
    return rows.map((row) => {
      if (!row.delivery_id) {
        return { ...toLibraryItem(row), latestDelivery: null };
      }
      const batch = row.delivery_batch_id
        ? (batchStatement.all(userId, row.delivery_batch_id) as unknown as {
            status: KindleDelivery["status"];
            updatedAt: string;
          }[])
        : [{ status: row.delivery_status as KindleDelivery["status"], updatedAt: row.delivery_updated_at as string }];
      const statuses = batch.map((entry) => entry.status);
      const status: KindleDelivery["status"] = statuses.includes("pending")
        ? "pending"
        : statuses.includes("failed")
          ? "failed"
          : "sent";
      return {
        ...toLibraryItem(row),
        latestDelivery: {
          id: row.delivery_id,
          status,
          updatedAt: batch.map((entry) => entry.updatedAt).sort().at(-1) as string,
          sentCount: statuses.filter((entry) => entry === "sent").length,
          totalCount: batch.length
        }
      };
    });
  }

  ensureOpdsToken(userId: string): string {
    const row = this.db.prepare("SELECT opds_token AS opdsToken FROM users WHERE id = ?").get(userId) as
      | { opdsToken?: string }
      | undefined;
    if (!row) {
      throw new Error("User not found.");
    }

    return row.opdsToken || this.rotateOpdsToken(userId);
  }

  rotateOpdsToken(userId: string): string {
    const token = randomToken();
    this.db.prepare("UPDATE users SET opds_token = ?, updated_at = datetime('now') WHERE id = ?").run(token, userId);
    return token;
  }

  getUserByOpdsToken(token: string | undefined): UserProfile | null {
    if (!token) {
      return null;
    }

    const row = this.db
      .prepare(
        `SELECT id, email, display_name AS displayName, verified_at AS verifiedAt, kindle_email AS kindleEmail,
                auto_send_to_kindle AS autoSendToKindle,
                subscription_retention_days AS subscriptionRetentionDays
         FROM users WHERE opds_token = ?`
      )
      .get(token) as
      | {
          id: string;
          email: string;
          displayName?: string;
          verifiedAt?: string;
          kindleEmail?: string;
          autoSendToKindle: number;
          subscriptionRetentionDays: number;
        }
      | undefined;

    return row ? toUserProfile(row) : null;
  }

  addLibraryItem(userId: string, input: LibraryItemInput): LibraryItem {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO library_items
           (id, user_id, type, subscription_id, title, source_url, filename, mime_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(
        id,
        userId,
        input.type,
        input.subscriptionId ?? null,
        input.title,
        input.sourceUrl ?? null,
        input.filename,
        input.mimeType
      );

    return this.getLibraryItem(id)!;
  }

  getLatestLibraryItem(userId: string): LibraryItem | null {
    const row = this.db
      .prepare("SELECT * FROM library_items WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(userId) as DbLibraryItem | undefined;
    return row ? toLibraryItem(row) : null;
  }

  getLibraryItemForUserByFilename(userId: string, filename: string): LibraryItem | null {
    const row = this.db
      .prepare("SELECT * FROM library_items WHERE user_id = ? AND filename = ?")
      .get(userId, filename) as DbLibraryItem | undefined;
    return row ? toLibraryItem(row) : null;
  }

  listRecentLibraryItems(userId: string, limit = 50): LibraryItem[] {
    return (
      this.db
        .prepare("SELECT * FROM library_items WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(userId, limit) as unknown as DbLibraryItem[]
    ).map(toLibraryItem);
  }

  listLibraryItemsBySubscription(userId: string, subscriptionId: string, limit = 50): LibraryItem[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM library_items
           WHERE user_id = ? AND subscription_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT ?`
        )
        .all(userId, subscriptionId, limit) as unknown as DbLibraryItem[]
    ).map(toLibraryItem);
  }

  listLibrarySubscriptions(userId: string): LibrarySubscription[] {
    return this.db
      .prepare(
        `SELECT subscriptions.id, subscriptions.title, COUNT(library_items.id) AS itemCount
         FROM subscriptions
         JOIN library_items ON library_items.subscription_id = subscriptions.id
         WHERE subscriptions.user_id = ?
         GROUP BY subscriptions.id, subscriptions.title
         ORDER BY subscriptions.title COLLATE NOCASE ASC`
      )
      .all(userId) as unknown as LibrarySubscription[];
  }

  addTemporaryFile(input: TemporaryFileInput): TemporaryFile {
    const id = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + input.retentionHours * 60 * 60 * 1000);
    
    this.db
      .prepare(
        `INSERT INTO temporary_files
           (id, user_id, source_library_item_id, filename, mime_type, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.userId,
        input.sourceLibraryItemId,
        input.filename,
        input.mimeType,
        now.toISOString(),
        expiresAt.toISOString()
      );
    
    return this.getTemporaryFile(id)!;
  }

  listTemporaryFiles(userId: string): TemporaryFile[] {
    return (
      this.db
        .prepare("SELECT * FROM temporary_files WHERE user_id = ? ORDER BY created_at DESC")
        .all(userId) as unknown as DbTemporaryFile[]
    ).map(toTemporaryFile);
  }

  listExpiredTemporaryFiles(): TemporaryFile[] {
    const now = new Date().toISOString();
    return (
      this.db
        .prepare("SELECT * FROM temporary_files WHERE expires_at <= ?")
        .all(now) as unknown as DbTemporaryFile[]
    ).map(toTemporaryFile);
  }

  cleanupExpiredTemporaryFiles(): number {
    const now = new Date().toISOString();
    // Get expired files before deleting them
    const expiredFiles = (
      this.db
        .prepare("SELECT * FROM temporary_files WHERE expires_at <= ?")
        .all(now) as unknown as DbTemporaryFile[]
    ).map(toTemporaryFile);
    
    // Delete from database
    const result = this.db
      .prepare("DELETE FROM temporary_files WHERE expires_at <= ?")
      .run(now);
    
    return Number(result.changes);
  }

  getTemporaryFileByFilename(userId: string, filename: string): TemporaryFile | null {
    const row = this.db
      .prepare("SELECT * FROM temporary_files WHERE user_id = ? AND filename = ?")
      .get(userId, filename) as DbTemporaryFile | undefined;
    return row ? toTemporaryFile(row) : null;
  }

  deleteTemporaryFile(userId: string, filename: string): boolean {
    const result = this.db
      .prepare("DELETE FROM temporary_files WHERE user_id = ? AND filename = ?")
      .run(userId, filename);
    return result.changes > 0;
  }

  getLibraryItem(id: string): LibraryItem | null {
    const row = this.db
      .prepare("SELECT * FROM library_items WHERE id = ?")
      .get(id) as DbLibraryItem | undefined;
    return row ? toLibraryItem(row) : null;
  }

  private getTemporaryFile(id: string): TemporaryFile | null {
    const row = this.db
      .prepare("SELECT * FROM temporary_files WHERE id = ?")
      .get(id) as DbTemporaryFile | undefined;
    return row ? toTemporaryFile(row) : null;
  }

  getLibraryItemForOpdsToken(token: string, filename: string): LibraryItem | null {
    const user = this.getUserByOpdsToken(token);
    if (!user) {
      return null;
    }

    const row = this.db
      .prepare("SELECT * FROM library_items WHERE user_id = ? AND filename = ?")
      .get(user.id, filename) as DbLibraryItem | undefined;
    return row ? toLibraryItem(row) : null;
  }

  createKindleDelivery(userId: string, input: KindleDeliveryInput): KindleDelivery {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO kindle_deliveries
           (id, user_id, batch_id, library_item_id, title, filename, kindle_email, trigger, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, datetime('now'), datetime('now'))`
      )
      .run(
        id,
        userId,
        input.batchId ?? null,
        input.libraryItemId ?? null,
        input.title,
        input.filename,
        normalizeEmail(input.kindleEmail),
        input.trigger
      );
    return this.getKindleDeliveryForUser(userId, id)!;
  }

  recordKindleDeliveryResult(
    deliveryId: string,
    result: { status: "sent"; messageId?: string; response?: string } | { status: "failed"; error: string }
  ): KindleDelivery {
    if (result.status === "sent") {
      this.db
        .prepare(
          `UPDATE kindle_deliveries
           SET status = 'sent', attempts = attempts + 1, message_id = ?, response = ?, error = NULL, updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(result.messageId ?? null, result.response ?? null, deliveryId);
    } else {
      this.db
        .prepare(
          `UPDATE kindle_deliveries
           SET status = 'failed', attempts = attempts + 1, error = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .run(result.error, deliveryId);
    }

    const delivery = this.getKindleDelivery(deliveryId);
    if (!delivery) {
      throw new Error("Delivery not found.");
    }
    return delivery;
  }

  listKindleDeliveries(userId: string, limit = 25): KindleDelivery[] {
    return (
      this.db
        .prepare("SELECT * FROM kindle_deliveries WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?")
        .all(userId, limit) as unknown as DbKindleDelivery[]
    ).map(toKindleDelivery);
  }

  getKindleDeliveryForUser(userId: string, deliveryId: string): KindleDelivery | null {
    const row = this.db
      .prepare("SELECT * FROM kindle_deliveries WHERE user_id = ? AND id = ?")
      .get(userId, deliveryId) as DbKindleDelivery | undefined;
    return row ? toKindleDelivery(row) : null;
  }

  pruneDeliveredPostsForUser(userId: string): string[] {
    const user = this.getUserById(userId);
    if (!user) {
      throw new Error("User not found.");
    }

    const rows = this.db
      .prepare(
        `SELECT delivered_posts.id, delivered_posts.filename
         FROM delivered_posts
         JOIN subscriptions ON subscriptions.id = delivered_posts.subscription_id
         WHERE subscriptions.user_id = ?
           AND delivered_posts.delivered_at < datetime('now', ?)`
      )
      .all(userId, `-${user.subscriptionRetentionDays} days`) as unknown as { id: string; filename?: string }[];

    if (rows.length === 0) {
      return [];
    }

    const ids = rows.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(", ");
    this.db.prepare(`DELETE FROM delivered_posts WHERE id IN (${placeholders})`).run(...ids);
    const filenames = rows.map((row) => row.filename).filter((filename): filename is string => Boolean(filename));
    if (filenames.length > 0) {
      const filenamePlaceholders = filenames.map(() => "?").join(", ");
      this.db
        .prepare(`DELETE FROM library_items WHERE user_id = ? AND filename IN (${filenamePlaceholders})`)
        .run(userId, ...filenames);
    }

    return filenames;
  }

  setDeliveredPostAgeForTest(postUrl: string, ageDays: number): void {
    this.db
      .prepare("UPDATE delivered_posts SET delivered_at = datetime('now', ?) WHERE post_url = ?")
      .run(`-${ageDays} days`, postUrl);
  }

  private getSubscription(id: string): SubscriptionRecord | null {
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(id) as DbSubscription | undefined;
    return row ? toSubscription(row) : null;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT,
        verified_at TEXT,
        kindle_email TEXT,
        auto_send_to_kindle INTEGER NOT NULL DEFAULT 1,
        subscription_retention_days INTEGER NOT NULL DEFAULT 30,
        opds_token TEXT UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        feed_url TEXT NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        last_checked_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(user_id, feed_url)
      );

      CREATE TABLE IF NOT EXISTS delivered_posts (
        id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        post_url TEXT NOT NULL,
        post_guid TEXT,
        title TEXT NOT NULL,
        filename TEXT,
        delivered_at TEXT NOT NULL,
        UNIQUE(subscription_id, post_url)
      );

      CREATE TABLE IF NOT EXISTS library_items (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        subscription_id TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        source_url TEXT,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(user_id, filename)
      );

      CREATE TABLE IF NOT EXISTS kindle_deliveries (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        library_item_id TEXT REFERENCES library_items(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        filename TEXT NOT NULL,
        kindle_email TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        message_id TEXT,
        response TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS temporary_files (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        source_library_item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kindle_devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        send_by_default INTEGER NOT NULL DEFAULT 1 CHECK (send_by_default IN (0, 1)),
        is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(user_id, email)
      );

      CREATE TABLE IF NOT EXISTS plex_logins (
        state_hash TEXT PRIMARY KEY,
        pin_id INTEGER NOT NULL,
        pin_code TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );
    `);
    this.addColumnIfMissing("users", "subscription_retention_days", "INTEGER NOT NULL DEFAULT 30");
    this.addColumnIfMissing("users", "opds_token", "TEXT");
    this.addColumnIfMissing("users", "display_name", "TEXT");
    if (this.addColumnIfMissing("users", "plex_account_id", "INTEGER")) {
      // First boot with native Plex sign-in: retire any cookie sessions left over
      // from the pre-header-trust email-code era so only Plex-issued sessions exist.
      this.db.exec("DELETE FROM sessions");
    }
    this.db.exec("DROP TABLE IF EXISTS magic_tokens");
    this.db.exec("DROP TABLE IF EXISTS login_codes");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_plex_account_id ON users(plex_account_id) WHERE plex_account_id IS NOT NULL"
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)");
    this.addColumnIfMissing("kindle_deliveries", "batch_id", "TEXT");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_kindle_devices_primary ON kindle_devices(user_id) WHERE is_primary = 1"
    );
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_kindle_devices_user_name ON kindle_devices(user_id, name COLLATE NOCASE)"
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_kindle_deliveries_batch ON kindle_deliveries(batch_id)");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_opds_token ON users(opds_token)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_kindle_deliveries_user_updated ON kindle_deliveries(user_id, updated_at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_temporary_files_expires_at ON temporary_files(expires_at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_temporary_files_user_filename ON temporary_files(user_id, filename)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_library_items_user_source_url ON library_items(user_id, source_url)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id) WHERE revoked_at IS NULL");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_kindle_deliveries_item_updated ON kindle_deliveries(library_item_id, updated_at)"
    );
    this.reconcileKindleDevices();
  }

  /**
   * users.kindle_email mirrors the primary device so older app images (which
   * only know that column) keep working. On startup, reconcile any changes an
   * older image made to the mirror back into kindle_devices.
   */
  private reconcileKindleDevices(): void {
    const rows = this.db
      .prepare(
        `SELECT users.id AS userId, users.kindle_email AS legacyEmail, primary_device.email AS primaryEmail,
                (SELECT COUNT(*) FROM kindle_devices WHERE kindle_devices.user_id = users.id) AS deviceCount
         FROM users
         LEFT JOIN kindle_devices primary_device
           ON primary_device.user_id = users.id AND primary_device.is_primary = 1`
      )
      .all() as unknown as { userId: string; legacyEmail: string | null; primaryEmail: string | null; deviceCount: number }[];

    for (const row of rows) {
      const legacyEmail = row.legacyEmail?.trim().toLowerCase() || null;
      if (legacyEmail === (row.primaryEmail ?? null) && (row.deviceCount > 0) === Boolean(row.primaryEmail)) {
        continue;
      }
      this.transaction(() => {
        if (!legacyEmail) {
          this.db.prepare("DELETE FROM kindle_devices WHERE user_id = ?").run(row.userId);
          this.syncKindleDevices(row.userId);
        } else {
          this.applyLegacyKindleEmail(row.userId, legacyEmail);
        }
      });
    }
  }

  private applyLegacyKindleEmail(userId: string, email: string): void {
    const devices = this.listKindleDevices(userId);
    const existing = devices.find((device) => device.email === email);
    const primary = devices.find((device) => device.isPrimary);
    if (existing) {
      if (primary && primary.id !== existing.id) {
        this.db.prepare("UPDATE kindle_devices SET is_primary = 0 WHERE id = ?").run(primary.id);
      }
      this.db
        .prepare(
          "UPDATE kindle_devices SET is_primary = 1, send_by_default = 1, updated_at = datetime('now') WHERE id = ?"
        )
        .run(existing.id);
    } else if (primary) {
      this.db
        .prepare("UPDATE kindle_devices SET email = ?, updated_at = datetime('now') WHERE id = ?")
        .run(email, primary.id);
    } else {
      const name = devices.some((device) => device.name.toLowerCase() === "kindle") ? `Kindle ${devices.length + 1}` : "Kindle";
      this.db
        .prepare(
          `INSERT INTO kindle_devices (id, user_id, name, email, send_by_default, is_primary, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 1, datetime('now'), datetime('now'))`
        )
        .run(randomUUID(), userId, name, email);
    }
    this.syncKindleDevices(userId);
  }

  /** Re-establishes device invariants and refreshes the users.kindle_email mirror. */
  private syncKindleDevices(userId: string): void {
    let devices = this.listKindleDevices(userId);
    if (devices.length > 0 && !devices.some((device) => device.isPrimary)) {
      const promoted = devices.find((device) => device.sendByDefault) ?? devices[0];
      this.db.prepare("UPDATE kindle_devices SET is_primary = 1 WHERE id = ?").run(promoted.id);
      devices = this.listKindleDevices(userId);
    }
    const primary = devices.find((device) => device.isPrimary);
    if (primary && !devices.some((device) => device.sendByDefault)) {
      this.db.prepare("UPDATE kindle_devices SET send_by_default = 1 WHERE id = ?").run(primary.id);
    }
    this.db
      .prepare("UPDATE users SET kindle_email = ?, updated_at = datetime('now') WHERE id = ?")
      .run(primary?.email ?? null, userId);
  }

  private assertDeviceUnique(devices: KindleDevice[], candidate: { name: string; email: string }): void {
    if (devices.some((device) => device.email === candidate.email)) {
      throw badRequest("That Kindle email is already added.");
    }
    if (devices.some((device) => device.name.toLowerCase() === candidate.name.toLowerCase())) {
      throw badRequest("You already have a Kindle with that name.");
    }
  }

  private transactionDepth = 0;

  private transaction(fn: () => void): void {
    if (this.transactionDepth > 0) {
      fn();
      return;
    }
    this.transactionDepth += 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  private addColumnIfMissing(table: string, column: string, definition: string): boolean {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
    if (columns.some((existing) => existing.name === column)) {
      return false;
    }
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }

  private getKindleDelivery(deliveryId: string): KindleDelivery | null {
    const row = this.db.prepare("SELECT * FROM kindle_deliveries WHERE id = ?").get(deliveryId) as
      | DbKindleDelivery
      | undefined;
    return row ? toKindleDelivery(row) : null;
  }
}

interface DbSubscription {
  id: string;
  user_id: string;
  feed_url: string;
  source_url: string;
  title: string;
  status: "active" | "paused";
  last_checked_at?: string;
}

interface DbLibraryItem {
  id: string;
  user_id: string;
  type: "article" | "subscription_post";
  subscription_id?: string;
  title: string;
  source_url?: string;
  filename: string;
  mime_type: LibraryItemMimeType;
  created_at: string;
}

interface DbKindleDevice {
  id: string;
  user_id: string;
  name: string;
  email: string;
  send_by_default: number;
  is_primary: number;
  created_at: string;
  updated_at: string;
}

interface DbKindleDelivery {
  id: string;
  user_id: string;
  batch_id?: string | null;
  library_item_id?: string;
  title: string;
  filename: string;
  kindle_email: string;
  trigger: KindleDelivery["trigger"];
  status: KindleDelivery["status"];
  attempts: number;
  message_id?: string;
  response?: string;
  error?: string;
  created_at: string;
  updated_at: string;
}

interface DbTemporaryFile {
  id: string;
  user_id: string;
  source_library_item_id: string;
  filename: string;
  mime_type: LibraryItemMimeType;
  created_at: string;
  expires_at: string;
}

function randomToken(): string {
  return randomBytes(36).toString("base64url");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function normalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new Error("Please enter a valid email address.");
  }
  return normalized;
}

function normalizeLookupEmail(email: string | undefined): string | null {
  if (!email) return null;
  try {
    return normalizeEmail(email);
  } catch {
    return null;
  }
}

function normalizeDisplayName(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 200);
}

function normalizeOptionalEmail(email: string | null): string | null {
  if (!email) {
    return null;
  }
  return normalizeEmail(email);
}

function toUserProfile(row: {
  id: string;
  email: string;
  displayName?: string;
  verifiedAt?: string;
  kindleEmail?: string;
  autoSendToKindle: number;
  subscriptionRetentionDays: number;
}): UserProfile {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName || undefined,
    verified: Boolean(row.verifiedAt),
    kindleEmail: row.kindleEmail || undefined,
    autoSendToKindle: row.autoSendToKindle === 1,
    subscriptionRetentionDays: row.subscriptionRetentionDays
  };
}

function clampRetentionDays(value: number): number {
  if (!Number.isInteger(value)) {
    throw new Error("Subscription retention must be a whole number of days.");
  }
  return Math.min(Math.max(value, 1), 365);
}

function toSubscription(row: DbSubscription): SubscriptionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    feedUrl: row.feed_url,
    sourceUrl: row.source_url,
    title: row.title,
    status: row.status,
    lastCheckedAt: row.last_checked_at || undefined
  };
}

function toLibraryItem(row: DbLibraryItem): LibraryItem {
  return {
    id: row.id,
    userId: row.user_id,
    type: row.type,
    subscriptionId: row.subscription_id || undefined,
    title: row.title,
    sourceUrl: row.source_url || undefined,
    filename: row.filename,
    mimeType: row.mime_type,
    createdAt: row.created_at
  };
}

function toKindleDevice(row: DbKindleDevice): KindleDevice {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    email: row.email,
    sendByDefault: row.send_by_default === 1,
    isPrimary: row.is_primary === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function normalizeDeviceName(value: string | undefined): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > MAX_KINDLE_DEVICE_NAME_LENGTH) {
    throw badRequest(`Kindle name must be 1-${MAX_KINDLE_DEVICE_NAME_LENGTH} characters.`);
  }
  return name;
}

function normalizeDeviceEmail(value: string | undefined): string {
  try {
    return normalizeEmail(typeof value === "string" ? value : "");
  } catch {
    throw badRequest("Please enter a valid Kindle email address.");
  }
}

function toKindleDelivery(row: DbKindleDelivery): KindleDelivery {
  return {
    id: row.id,
    userId: row.user_id,
    batchId: row.batch_id || undefined,
    libraryItemId: row.library_item_id || undefined,
    title: row.title,
    filename: row.filename,
    kindleEmail: row.kindle_email,
    trigger: row.trigger,
    status: row.status,
    attempts: row.attempts,
    messageId: row.message_id || undefined,
    response: row.response || undefined,
    error: row.error || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function toTemporaryFile(row: DbTemporaryFile): TemporaryFile {
  return {
    id: row.id,
    userId: row.user_id,
    sourceLibraryItemId: row.source_library_item_id,
    filename: row.filename,
    mimeType: row.mime_type,
    createdAt: row.created_at,
    expiresAt: row.expires_at
  };
}
