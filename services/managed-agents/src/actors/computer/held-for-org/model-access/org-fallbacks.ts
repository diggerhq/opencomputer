// The organization's model fallbacks as the Computer Durable Object keeps
// them (work 164; what they are and the order sessions use them in:
// org-model-key.ts). One table, `org_model_fallbacks`, a row per fallback,
// ordered by `position` within its provider; the value sealed under
// `org-model-fallback`, bound to the organization, provider and id.
//
// The single key per provider that came before (the `orgModelKey*` and
// `orgOpenaiKey*` settings) migrates on first use: it becomes position 1 of
// its provider and the settings go, so there is one path, not two.
//
// Health is stored as it is learned (`observed`): `limited_until` from a 429,
// `invalid_at` from a 401. Neither is ever cleared by time passing: a limit
// simply lies in the past, and an invalid fallback stays out until an admin
// removes it and adds a working one. Because invalid is for good, a 401 on an
// API key is confirmed first (verify-fallback.ts): the key is marked invalid
// only when the provider rejects it on a request of our own too. An API key
// the provider rejects is refused when it is added.
//
// An OpenAI subscription is a ChatGPT login, connected by a code (never
// pasted): its value is both tokens and the account (org-model-key.ts
// `chatgptValue`), resealed under the same row when the hosted overlay
// refreshes it (`updateChatgpt`). A 401 on it asks for that refresh; only a
// refused refresh makes it invalid (`invalidate`).

import { seal, unseal } from "../../../../crypto/seal.js";
import { chatgptFallbackKey, modelKey, OPENAI_KEY_PROFILE, anthropicFallbackProfile, type OrgCodexCredential } from "./model-key.js";
import { type FallbackVerdict, upstreamErrorType } from "./verify-fallback.js";
import {
  MAX_ORG_FALLBACKS,
  ORG_KEY_PROVIDERS,
  ORG_MODEL_KEY_ERRORS,
  type ChatgptFallbackTokens,
  chatgptValue,
  parseChatgptValue,
  validChatgptTokens,
  type OrgFallbackKind,
  type OrgFallbackRow,
  type OrgFallbackView,
  type OrgFallbacksView,
  type OrgKeyProvider,
  defaultLabel,
  fallbackViews,
  kindOfKey,
  last4,
  observedFallbackHealth,
  parseFallback,
  parseLabel,
  serving,
} from "./org-model-key.js";

const PURPOSE = "org-model-fallback";

export type OrgFallbackRefusal = { ok: false; status: number; code: string; message: string };

export interface OrgFallbacksDeps {
  sql: SqlStorage;
  encryptionKey: () => string | undefined;
  accountId: () => string | undefined;
  /** The single key stored before work 164, unsealed; undefined when there is none. */
  legacy: (provider: OrgKeyProvider) => Promise<{ value: string; setAt: string } | undefined>;
  /** Removes that key's settings once it is a row. */
  dropLegacy: (provider: OrgKeyProvider) => void;
  /** Asks the provider whether a credential works (verify-fallback.ts). Absent: nothing is checked. */
  verify?: (provider: OrgKeyProvider, kind: OrgFallbackKind, value: string) => Promise<FallbackVerdict>;
  now?: () => number;
}

/** A 401 on a fallback that its own check just passed is not confirmed again within this long: one check per burst. */
const RECHECK_MS = 60_000;

/** What changed for the sessions: the serving fallback of `provider` may be another now. */
export type FallbackChange = { provider: OrgKeyProvider; position: number; kind: OrgFallbackKind; health: "limited" | "invalid" };

/** A proxy answer on a fallback: its health changed, or a ChatGPT login's access token was refused and wants a refresh. */
export type FallbackObservation = { change: FallbackChange } | { refresh: string };

/** A ChatGPT fallback as the hosted overlay's refresh sees it. */
export type ChatgptFallback = { id: string; tokens: ChatgptFallbackTokens };

type Row = {
  id: string;
  provider: string;
  kind: string;
  label: string;
  sealed: string;
  last4: string;
  position: number;
  added_by: string | null;
  set_at: string;
  limited_until: number | null;
  invalid_at: number | null;
};

export class OrgFallbacks {
  private migration: Promise<void> | undefined;
  /** Unsealed values by ciphertext, and route keys by ciphertext: a fallback's value never changes under its row. */
  private readonly opened = new Map<string, string>();
  private readonly routeKeys = new Map<string, string>();
  /** When each fallback (by id) last passed its check after a 401. */
  private readonly passed = new Map<string, number>();

  constructor(private readonly deps: OrgFallbacksDeps) {
    deps.sql.exec(`
      CREATE TABLE IF NOT EXISTS org_model_fallbacks (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        sealed TEXT NOT NULL,
        last4 TEXT NOT NULL,
        position INTEGER NOT NULL,
        added_by TEXT,
        set_at TEXT NOT NULL,
        limited_until INTEGER,
        invalid_at INTEGER
      );
    `);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** `provider`'s fallbacks in order. */
  private rows(provider: OrgKeyProvider): OrgFallbackRow[] {
    return [...this.deps.sql.exec<Row>("SELECT * FROM org_model_fallbacks WHERE provider = ? ORDER BY position", provider)].map((row) => ({
      id: row.id,
      provider: row.provider as OrgKeyProvider,
      kind: row.kind as OrgFallbackKind,
      label: row.label,
      sealed: row.sealed,
      last4: row.last4,
      position: row.position,
      addedBy: row.added_by,
      setAt: row.set_at,
      limitedUntil: row.limited_until,
      invalidAt: row.invalid_at,
    }));
  }

  private row(id: string): OrgFallbackRow | undefined {
    for (const provider of ORG_KEY_PROVIDERS) {
      const found = this.rows(provider).find((row) => row.id === id);
      if (found) return found;
    }
    return undefined;
  }

  private context(provider: OrgKeyProvider, id: string): string {
    return `${this.deps.accountId() ?? ""}\0org-fallback\0${provider}\0${id}`;
  }

  private async open(row: OrgFallbackRow): Promise<string> {
    const known = this.opened.get(row.sealed);
    if (known !== undefined) return known;
    const value = await unseal(row.sealed, this.deps.encryptionKey(), PURPOSE, this.context(row.provider, row.id));
    this.opened.set(row.sealed, value);
    return value;
  }

  /** The single key from before work 164 becomes position 1 of its provider, once. */
  // Concurrent callers share one run: seal() awaits before the insert, so two runs would both see no rows and insert twice.
  private migrate(): Promise<void> {
    if (!this.deps.accountId()) return Promise.resolve();
    this.migration ??= this.runMigration().catch((error: unknown) => {
      this.migration = undefined;
      throw error;
    });
    return this.migration;
  }

  private async runMigration(): Promise<void> {
    for (const provider of ORG_KEY_PROVIDERS) {
      const legacy = await this.deps.legacy(provider);
      if (!legacy) continue;
      if (!this.rows(provider).length) {
        const kind = kindOfKey(legacy.value);
        await this.insert(provider, kind, defaultLabel(kind, 1), legacy.value, null, legacy.setAt);
        console.log(JSON.stringify({ level: "info", event: "computer.org_fallback_migrated", provider }));
      }
      this.deps.dropLegacy(provider);
    }
  }

  private async insert(provider: OrgKeyProvider, kind: OrgFallbackKind, label: string, value: string, addedBy: string | null, setAt: string, shown = value): Promise<OrgFallbackRow> {
    const id = `fb_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const sealed = await seal(value, this.deps.encryptionKey(), PURPOSE, this.context(provider, id));
    const position = (this.rows(provider).at(-1)?.position ?? 0) + 1;
    this.deps.sql.exec(
      "INSERT INTO org_model_fallbacks (id, provider, kind, label, sealed, last4, position, added_by, set_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      provider,
      kind,
      label,
      sealed,
      last4(shown),
      position,
      addedBy,
      setAt,
    );
    this.opened.set(sealed, value);
    return this.rows(provider).find((row) => row.id === id)!;
  }

  /** Whether any fallback is connected, healthy or not. */
  async any(): Promise<boolean> {
    await this.migrate();
    return [...this.deps.sql.exec("SELECT 1 FROM org_model_fallbacks LIMIT 1")].length > 0;
  }

  /** The value sessions of `provider` run on now (the first healthy fallback, of `kind` when given), with its kind; undefined when none is. */
  async serving(provider: OrgKeyProvider, kind?: OrgFallbackKind): Promise<{ id: string; value: string; kind: OrgFallbackKind; position: number } | undefined> {
    await this.migrate();
    const now = this.now();
    for (const row of this.rows(provider)) {
      if (serving([row], now) !== row || (kind && row.kind !== kind)) continue;
      try {
        return { id: row.id, value: await this.open(row), kind: row.kind, position: row.position };
      } catch {
        // A row that cannot be opened (a rotated master key) is skipped, like a rejected one.
        console.error(JSON.stringify({ level: "error", event: "computer.org_fallback_undecryptable", provider }));
      }
    }
    return undefined;
  }

  /** What Codex sessions run on now (model-key.ts `orgCodexRoute`): an API key, or a ChatGPT login's access token. */
  async servingCodex(): Promise<OrgCodexCredential | undefined> {
    const served = await this.serving("openai");
    if (!served) return undefined;
    if (served.kind !== "subscription") return served.value;
    const tokens = parseChatgptValue(served.value);
    return tokens ? { id: served.id, token: tokens.accessToken, accountId: tokens.accountId } : undefined;
  }

  async view(): Promise<OrgFallbacksView> {
    await this.migrate();
    const now = this.now();
    return { anthropic: fallbackViews(this.rows("anthropic"), now), openai: fallbackViews(this.rows("openai"), now) };
  }

  private viewOf(provider: OrgKeyProvider, id: string): OrgFallbackView {
    return fallbackViews(this.rows(provider), this.now()).find((view) => view.id === id)!;
  }

  async add(provider: OrgKeyProvider, kind: OrgFallbackKind, rawLabel: unknown, raw: unknown, addedBy: string | undefined): Promise<{ ok: true; fallback: OrgFallbackView } | OrgFallbackRefusal> {
    await this.migrate();
    const parsed = parseFallback(provider, kind, raw);
    if (!parsed.ok) return { ok: false, ...parsed.refusal };
    const count = this.rows(provider).length;
    if (count >= MAX_ORG_FALLBACKS) return { ok: false, ...ORG_MODEL_KEY_ERRORS.full };
    const label = rawLabel === undefined || rawLabel === "" ? defaultLabel(kind, count + 1) : parseLabel(rawLabel);
    if (!label) return { ok: false, ...ORG_MODEL_KEY_ERRORS.label };
    const rejected = await this.rejectedOnAdd(provider, kind, parsed.value);
    if (rejected) return rejected;
    const row = await this.insert(provider, kind, label, parsed.value, addedBy ?? null, new Date(this.now()).toISOString());
    return { ok: true, fallback: this.viewOf(provider, row.id) };
  }

  /** The refusal of a credential the provider rejects; undefined when it works or the check has no verdict. */
  private async rejectedOnAdd(provider: OrgKeyProvider, kind: OrgFallbackKind, value: string): Promise<OrgFallbackRefusal | undefined> {
    if ((await this.deps.verify?.(provider, kind, value)) !== "rejected") return undefined;
    console.log(JSON.stringify({ level: "info", event: "computer.org_fallback_rejected_on_add", accountId: this.deps.accountId(), provider, kind }));
    return { ok: false, ...(provider === "openai" ? ORG_MODEL_KEY_ERRORS.openaiRejected : ORG_MODEL_KEY_ERRORS.rejected) };
  }

  /** A label for a fallback about to be added, checked as `add` checks it; a refusal when the list is full. */
  async nextLabel(provider: OrgKeyProvider, kind: OrgFallbackKind, rawLabel: unknown): Promise<{ ok: true; label: string } | OrgFallbackRefusal> {
    await this.migrate();
    const count = this.rows(provider).length;
    if (count >= MAX_ORG_FALLBACKS) return { ok: false, ...ORG_MODEL_KEY_ERRORS.full };
    const label = rawLabel === undefined || rawLabel === "" ? defaultLabel(kind, count + 1) : parseLabel(rawLabel);
    return label ? { ok: true, label } : { ok: false, ...ORG_MODEL_KEY_ERRORS.label };
  }

  // ---------------------------------------------------------------- ChatGPT logins (OpenAI subscriptions, by a connect code)

  /** A ChatGPT login an admin connected with `model connect codex --code`, appended at the bottom; shown by its account id. */
  async addChatgpt(rawLabel: unknown, tokens: ChatgptFallbackTokens, addedBy: string | undefined): Promise<{ ok: true; fallback: OrgFallbackView } | OrgFallbackRefusal> {
    if (!validChatgptTokens(tokens)) return { ok: false, ...ORG_MODEL_KEY_ERRORS.chatgptLogin };
    const label = await this.nextLabel("openai", "subscription", rawLabel);
    if (!label.ok) return label;
    const row = await this.insert("openai", "subscription", label.label, chatgptValue(tokens), addedBy ?? null, new Date(this.now()).toISOString(), tokens.accountId);
    return { ok: true, fallback: this.viewOf("openai", row.id) };
  }

  /** Every ChatGPT login not yet invalid, for the overlay to keep refreshed. */
  async chatgptLogins(): Promise<ChatgptFallback[]> {
    await this.migrate();
    const logins: ChatgptFallback[] = [];
    for (const row of this.rows("openai")) {
      if (row.kind !== "subscription" || row.invalidAt !== null) continue;
      try {
        const tokens = parseChatgptValue(await this.open(row));
        if (tokens) logins.push({ id: row.id, tokens });
      } catch {
        console.error(JSON.stringify({ level: "error", event: "computer.org_fallback_undecryptable", provider: "openai" }));
      }
    }
    return logins;
  }

  /** A refreshed ChatGPT login: its tokens are resealed under the same row. False when it is gone (removed meanwhile). */
  async updateChatgpt(id: string, tokens: ChatgptFallbackTokens): Promise<boolean> {
    const row = this.row(id);
    if (!row || row.provider !== "openai" || row.kind !== "subscription" || !validChatgptTokens(tokens)) return false;
    const sealed = await seal(chatgptValue(tokens), this.deps.encryptionKey(), PURPOSE, this.context("openai", id));
    // Removed while sealing: nothing to update.
    if (!this.row(id)) return false;
    this.deps.sql.exec("UPDATE org_model_fallbacks SET sealed = ? WHERE id = ?", sealed, id);
    this.opened.delete(row.sealed);
    this.opened.set(sealed, chatgptValue(tokens));
    return true;
  }

  /** A fallback whose login is dead (a refused refresh): invalid until an admin removes it. Undefined when it already was, or is gone. */
  invalidate(id: string): FallbackChange | undefined {
    const row = this.row(id);
    if (!row || row.invalidAt !== null) return undefined;
    this.deps.sql.exec("UPDATE org_model_fallbacks SET invalid_at = ? WHERE id = ?", this.now(), id);
    console.log(JSON.stringify({ level: "info", event: "computer.org_fallback_health", provider: row.provider, position: row.position, kind: row.kind, health: "invalid" }));
    return { provider: row.provider, position: row.position, kind: row.kind, health: "invalid" };
  }

  async rename(id: string, rawLabel: unknown): Promise<{ ok: true; fallback: OrgFallbackView } | OrgFallbackRefusal> {
    await this.migrate();
    const row = this.row(id);
    if (!row) return { ok: false, ...ORG_MODEL_KEY_ERRORS.unknown };
    const label = parseLabel(rawLabel);
    if (!label) return { ok: false, ...ORG_MODEL_KEY_ERRORS.label };
    this.deps.sql.exec("UPDATE org_model_fallbacks SET label = ? WHERE id = ?", label, id);
    return { ok: true, fallback: this.viewOf(row.provider, id) };
  }

  /** `ids` is every fallback of `provider`, each once, in the new order. */
  async reorder(provider: OrgKeyProvider, ids: unknown): Promise<{ ok: true; fallbacks: OrgFallbackView[] } | OrgFallbackRefusal> {
    await this.migrate();
    const current = this.rows(provider).map((row) => row.id);
    if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids).size !== ids.length || !ids.every((id) => current.includes(id))) {
      return { ok: false, ...ORG_MODEL_KEY_ERRORS.order };
    }
    ids.forEach((id, index) => this.deps.sql.exec("UPDATE org_model_fallbacks SET position = ? WHERE id = ?", index + 1, id));
    return { ok: true, fallbacks: fallbackViews(this.rows(provider), this.now()) };
  }

  async remove(id: string): Promise<{ ok: true; provider?: OrgKeyProvider }> {
    await this.migrate();
    const row = this.row(id);
    if (!row) return { ok: true };
    this.deps.sql.exec("DELETE FROM org_model_fallbacks WHERE id = ?", id);
    this.renumber(row.provider);
    return { ok: true, provider: row.provider };
  }

  private renumber(provider: OrgKeyProvider): void {
    this.rows(provider).forEach((row, index) => this.deps.sql.exec("UPDATE org_model_fallbacks SET position = ? WHERE id = ?", index + 1, row.id));
  }

  // ---------------------------------------------------------------- the single-key routes (`/model-key`, the installed CLI)

  /** PUT /model-key/{provider}: the key replaces the first API key, or is added first when there is none. */
  async putKey(provider: OrgKeyProvider, raw: unknown, addedBy: string | undefined): Promise<{ ok: true } | OrgFallbackRefusal> {
    await this.migrate();
    const value = typeof raw === "string" ? raw.trim() : raw;
    const kind = typeof value === "string" ? kindOfKey(value) : "api_key";
    const parsed = parseFallback(provider, kind, value);
    if (!parsed.ok) return { ok: false, ...parsed.refusal };
    const rejected = await this.rejectedOnAdd(provider, kind, parsed.value);
    if (rejected) return rejected;
    const rows = this.rows(provider);
    const replaced = rows.find((row) => row.kind === kind);
    if (replaced) this.deps.sql.exec("DELETE FROM org_model_fallbacks WHERE id = ?", replaced.id);
    else if (rows.length >= MAX_ORG_FALLBACKS) return { ok: false, ...ORG_MODEL_KEY_ERRORS.full };
    const row = await this.insert(provider, kind, replaced?.label ?? defaultLabel(kind, 1), parsed.value, addedBy ?? null, new Date(this.now()).toISOString());
    // In the replaced one's place, else first.
    const order = this.rows(provider).filter((r) => r.id !== row.id).map((r) => r.id);
    order.splice(replaced ? replaced.position - 1 : 0, 0, row.id);
    order.forEach((id, index) => this.deps.sql.exec("UPDATE org_model_fallbacks SET position = ? WHERE id = ?", index + 1, id));
    return { ok: true };
  }

  /** DELETE /model-key/{provider}: every fallback of the provider goes. */
  async clear(provider: OrgKeyProvider): Promise<boolean> {
    await this.migrate();
    const had = this.rows(provider).length > 0;
    this.deps.sql.exec("DELETE FROM org_model_fallbacks WHERE provider = ?", provider);
    return had;
  }

  /** GET /model-key: per provider, the serving fallback (else the first) as the old single key. */
  async firstView(provider: OrgKeyProvider): Promise<{ set: false } | { set: true; last4: string; setAt: string }> {
    await this.migrate();
    const rows = this.rows(provider);
    const row = serving(rows, this.now()) ?? rows[0];
    return row ? { set: true, last4: row.last4, setAt: row.setAt } : { set: false };
  }

  // ---------------------------------------------------------------- health

  /** The route key (model-key.ts `modelKey`) a fallback goes to the host under. */
  private async routeKey(row: OrgFallbackRow): Promise<string | undefined> {
    if (row.provider === "openai" && row.kind === "subscription") return chatgptFallbackKey(row.id);
    const known = this.routeKeys.get(row.sealed);
    if (known) return known;
    try {
      const value = await this.open(row);
      const profile = row.provider === "openai" ? OPENAI_KEY_PROFILE : anthropicFallbackProfile(value);
      const key = await modelKey(profile, { token: value });
      this.routeKeys.set(row.sealed, key);
      return key;
    } catch {
      return undefined;
    }
  }

  /**
   * The proxy's `model-observed` for a credential: when it is one of the fallbacks and the answer is a 429 or
   * a 401, its health changes and the provider is returned, for the sessions to move to the next one. A 401 on
   * a ChatGPT login changes nothing yet: its id is returned for a refresh.
   */
  async observed(observed: { key: string; status?: number; headers?: Record<string, string>; body?: string }): Promise<FallbackObservation | undefined> {
    if (observed.status !== 429 && observed.status !== 401) return undefined;
    await this.migrate();
    const now = this.now();
    for (const provider of ORG_KEY_PROVIDERS) {
      for (const row of this.rows(provider)) {
        if ((await this.routeKey(row)) !== observed.key) continue;
        const health = observedFallbackHealth(row.kind, observed, now, provider);
        if (!health) return undefined;
        if (health.status === "refresh") return row.invalidAt === null ? { refresh: row.id } : undefined;
        if (health.status === "invalid") {
          if (row.invalidAt !== null) return undefined;
          const upstream = upstreamErrorType(observed.body);
          if (!(await this.confirmRejected(row, now))) {
            console.log(JSON.stringify({ level: "warn", event: "computer.org_fallback_401_unconfirmed", accountId: this.deps.accountId(), provider, position: row.position, kind: row.kind, upstream }));
            return undefined;
          }
          // The row may have gone or changed while the check ran.
          if (this.row(row.id)?.invalidAt !== null) return undefined;
          console.log(JSON.stringify({ level: "info", event: "computer.org_fallback_rejected", accountId: this.deps.accountId(), provider, position: row.position, kind: row.kind, upstream }));
          this.deps.sql.exec("UPDATE org_model_fallbacks SET invalid_at = ? WHERE id = ?", now, row.id);
        } else {
          if (row.limitedUntil !== null && row.limitedUntil >= health.until) return undefined;
          this.deps.sql.exec("UPDATE org_model_fallbacks SET limited_until = ? WHERE id = ?", health.until, row.id);
        }
        console.log(JSON.stringify({ level: "info", event: "computer.org_fallback_health", provider, position: row.position, kind: row.kind, health: health.status }));
        return { change: { provider, position: row.position, kind: row.kind, health: health.status } };
      }
    }
    return undefined;
  }

  /**
   * Whether a 401 on `row` is the credential's: a subscription's always is (it is not checked); an API key's
   * is when the provider rejects it on a check of our own, or the check has no verdict. A key that passed
   * within RECHECK_MS is not checked again: the 401 is not its.
   */
  private async confirmRejected(row: OrgFallbackRow, now: number): Promise<boolean> {
    if (!this.deps.verify || row.kind === "subscription") return true;
    const passedAt = this.passed.get(row.id);
    if (passedAt !== undefined && now - passedAt < RECHECK_MS) return false;
    let value: string;
    try {
      value = await this.open(row);
    } catch {
      return true;
    }
    const verdict = await this.deps.verify(row.provider, row.kind, value);
    if (verdict !== "ok") return true;
    this.passed.set(row.id, now);
    return false;
  }

  /** When the earliest rate-limited fallback recovers, for the object's alarm; null when none is limited. */
  nextRecovery(): number | null {
    const at = [...this.deps.sql.exec<{ at: number | null }>("SELECT MIN(limited_until) AS at FROM org_model_fallbacks WHERE limited_until > ? AND invalid_at IS NULL", this.now())][0]?.at;
    return at ?? null;
  }
}
