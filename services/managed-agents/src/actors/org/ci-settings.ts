// The organization's CI runner settings (work 168): whether `runs-on: opencomputer` jobs run on its
// Computer, whether a job that finds no free slot may overflow to a Lambda MicroVM, and the monthly
// overflow cap in dollars. Held as JSON in `meta.ci` (org/schema.ts); NULL is the defaults (CI off; overflow
// on with a $50 cap, so turning CI on alone gives the onboarding's both ticks). The dashboard sends the
// whole object on every change (web ci-api.ts putCiSettings): it replaces what is stored, never merges.
// A change owes `Computer.changed`, so the Computer re-reads it and sets or removes its host's CI marker.

import type { Sql } from "../../durable/sql.js";
import { owed } from "../../durable/outbox.js";
import type { Refusal, Reply } from "../../durable/rpc-reply.js";
import type { OrgCiSettings } from "./contract.js";

export const CI_DEFAULTS: OrgCiSettings = { enabled: false, overflow: true, overflowCapUsd: 50 };
/** The highest overflow cap an admin may set, in dollars a month. */
export const MAX_OVERFLOW_CAP_USD = 100_000;

const refusal = (code: string, status: number, message: string, more: Record<string, unknown>): Refusal => ({ ...more, ok: false, code, status, message });

const FIELDS = ["enabled", "overflow", "overflowCapUsd"] as const;

/** The stored settings, each field its default where the row has none or holds something else. */
export function ciSettings(sql: Sql): OrgCiSettings {
  const raw = sql.exec<{ ci: string | null }>("SELECT ci FROM meta WHERE k = 1")[0]?.ci ?? null;
  let stored: Partial<Record<(typeof FIELDS)[number], unknown>> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as typeof stored;
    } catch {
      // A row this code did not write: the defaults.
    }
  }
  return {
    enabled: typeof stored.enabled === "boolean" ? stored.enabled : CI_DEFAULTS.enabled,
    overflow: typeof stored.overflow === "boolean" ? stored.overflow : CI_DEFAULTS.overflow,
    overflowCapUsd: validCap(stored.overflowCapUsd) ? stored.overflowCapUsd : CI_DEFAULTS.overflowCapUsd,
  };
}

const validCap = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_OVERFLOW_CAP_USD;

/** Checks a `ci` value: the whole object, every field; the refusal names the field. */
export function checkCiPatch(value: unknown): Reply<{ patch: OrgCiSettings }> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refusal("invalid_request", 400, "ci is an object.", { field: "ci" });
  const p = value as Record<string, unknown>;
  for (const field of Object.keys(p)) {
    if (!(FIELDS as readonly string[]).includes(field)) return refusal("invalid_request", 400, `Unknown field ci.${field}.`, { field: `ci.${field}` });
  }
  if (typeof p.enabled !== "boolean") return refusal("invalid_request", 400, "ci.enabled is true or false.", { field: "ci.enabled" });
  if (typeof p.overflow !== "boolean") return refusal("invalid_request", 400, "ci.overflow is true or false.", { field: "ci.overflow" });
  if (!validCap(p.overflowCapUsd)) {
    return refusal("invalid_request", 400, `ci.overflowCapUsd is a number from 0 to ${MAX_OVERFLOW_CAP_USD}.`, { field: "ci.overflowCapUsd" });
  }
  return { ok: true, patch: { enabled: p.enabled, overflow: p.overflow, overflowCapUsd: p.overflowCapUsd } };
}

/** Replaces what is stored with a checked value; owes `Computer.changed` when `enabled` changed. */
export function applyCiPatch(sql: Sql, next: OrgCiSettings): OrgCiSettings {
  const before = ciSettings(sql);
  sql.exec("UPDATE meta SET ci = ? WHERE k = 1", JSON.stringify(next));
  if (next.enabled !== before.enabled) owed.add(sql, { group: "changed", key: "changed:org", call: "Computer.changed", body: {} });
  return next;
}
