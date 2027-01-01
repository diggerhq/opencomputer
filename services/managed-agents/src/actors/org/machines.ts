// An organization's machines (work 224, design 036): its first machine, named by the organization's id, and the extra
// machines after it, each `mc_` + 16 (spec 34.1), its own Computer object and VM. Org keeps the list: which extras
// there are and in what order (machine 2, 3, …), and the settings that say how many may be awake and what they may cost.
//
// Two kinds of extra (design 036 1, 2027-01-01): always-on machines, which never sleep, get new work before burst ones
// and are billed flat monthly; and burst machines, which wake when every awake machine is full and sleep after 15 idle
// minutes, billed by the minute up to `capUsd`. The first `alwaysOn` extras (by number) are always on, the next `burst`
// are burst; any after those is kept but never woken.
//
// Behind a per-organization flag, `allowed`, which only an operator sets and which is off by default: an organization
// without it has its first machine alone, exactly as before. Admins set the numbers and the cap once it is on.
// Lowering a number deletes nothing: an extra keeps its id and its disk, and is only not woken (placement, work 224
// step 3). Held as JSON in `meta.machines`; NULL is the defaults.

import type { Sql } from "../../durable/sql.js";
import { owed } from "../../durable/outbox.js";
import type { Refusal, Reply } from "../../durable/rpc-reply.js";
import { mintId } from "../../ids/session-ids.js";
import type { OrgMachine, OrgMachinesSettings } from "./contract.js";

/** How many burst machines an organization may choose (design 036: Off, 1, 2, 4 or 8). */
export const BURST_CHOICES = [0, 1, 2, 4, 8] as const;
/** The most always-on machines beyond the first an admin may set. */
export const MAX_ALWAYS_ON = 16;
export const MACHINES_DEFAULTS: OrgMachinesSettings = { allowed: false, alwaysOn: 0, burst: 0, capUsd: 50 };
/** The highest monthly cap an admin may set, in dollars. */
export const MAX_MACHINES_CAP_USD = 100_000;

const refusal = (code: string, status: number, message: string, more: Record<string, unknown>): Refusal => ({ ...more, ok: false, code, status, message });
const validBurst = (value: unknown): value is OrgMachinesSettings["burst"] => (BURST_CHOICES as readonly unknown[]).includes(value);
const validAlwaysOn = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_ALWAYS_ON;
const validCap = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_MACHINES_CAP_USD;

/** `meta.machines` and `machine_extra`; only when missing, so a store folded from an older one may run it too. */
export function addMachines(sql: Sql): void {
  if (!sql.exec<{ name: string }>("PRAGMA table_info(meta)").some((column) => column.name === "machines")) sql.exec("ALTER TABLE meta ADD COLUMN machines TEXT");
  // `n`: the machine's number as people see it, from 2 (the first machine is 1). `bound`: Computer.bindMachine answered.
  sql.exec("CREATE TABLE IF NOT EXISTS machine_extra (id TEXT PRIMARY KEY, n INTEGER NOT NULL UNIQUE, bound INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)");
}

/** What `meta.machines` holds, as written: an empty object for NULL or a row this code did not write. */
function stored(sql: Sql): Record<string, unknown> {
  const raw = sql.exec<{ machines: string | null }>("SELECT machines FROM meta WHERE k = 1")[0]?.machines ?? null;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // A row this code did not write: the defaults.
  }
  return {};
}

/** The settings, each field its default where the row has none or holds something else. */
export function machinesSettings(sql: Sql): OrgMachinesSettings {
  const raw = stored(sql);
  const allowed = raw.allowed === true;
  return {
    allowed,
    // Without the flag, none: what an admin chose before it was turned off does not wake anything.
    alwaysOn: allowed && validAlwaysOn(raw.alwaysOn) ? raw.alwaysOn : MACHINES_DEFAULTS.alwaysOn,
    burst: allowed && validBurst(raw.burst) ? raw.burst : MACHINES_DEFAULTS.burst,
    capUsd: validCap(raw.capUsd) ? raw.capUsd : MACHINES_DEFAULTS.capUsd,
  };
}

function store(sql: Sql, next: OrgMachinesSettings): void {
  sql.exec("UPDATE meta SET machines = ? WHERE k = 1", JSON.stringify(next));
}

type AdminPart = Pick<OrgMachinesSettings, "alwaysOn" | "burst" | "capUsd">;
const ADMIN_FIELDS = ["alwaysOn", "burst", "capUsd"];

/** Checks an admin's `machines` value: the whole object, `alwaysOn`, `burst` and `capUsd`; the refusal names the field. */
export function checkMachinesPatch(sql: Sql, value: unknown): Reply<{ patch: AdminPart }> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refusal("invalid_request", 400, "machines is an object.", { field: "machines" });
  const p = value as Record<string, unknown>;
  for (const field of Object.keys(p)) {
    if (!ADMIN_FIELDS.includes(field)) return refusal("invalid_request", 400, `Unknown field machines.${field}.`, { field: `machines.${field}` });
  }
  if (!machinesSettings(sql).allowed) return refusal("machines_not_enabled", 403, "Extra machines are not enabled for this organization.", { field: "machines" });
  if (!validAlwaysOn(p.alwaysOn)) return refusal("invalid_request", 400, `machines.alwaysOn is a whole number from 0 to ${MAX_ALWAYS_ON}.`, { field: "machines.alwaysOn" });
  if (!validBurst(p.burst)) return refusal("invalid_request", 400, `machines.burst is one of ${BURST_CHOICES.join(", ")}.`, { field: "machines.burst" });
  if (!validCap(p.capUsd)) return refusal("invalid_request", 400, `machines.capUsd is a number from 0 to ${MAX_MACHINES_CAP_USD}.`, { field: "machines.capUsd" });
  return { ok: true, patch: { alwaysOn: p.alwaysOn, burst: p.burst, capUsd: p.capUsd } };
}

/** Stores a checked admin value; makes the extras it names that are not there yet. */
export function applyMachinesPatch(sql: Sql, now: number, patch: AdminPart): OrgMachinesSettings {
  const next = { ...machinesSettings(sql), ...patch };
  store(sql, next);
  ensureExtras(sql, now, next.alwaysOn + next.burst);
  return next;
}

/** An operator's switch (the per-organization flag). Turned off, no extra wakes; the list and the disks stay. */
export function setMachinesAllowed(sql: Sql, allowed: boolean): OrgMachinesSettings {
  // The numbers stay stored: turned on again, they count again (`machinesSettings` reads none while it is off).
  sql.exec("UPDATE meta SET machines = ? WHERE k = 1", JSON.stringify({ ...stored(sql), allowed }));
  return machinesSettings(sql);
}

/** Mints extras up to `count` and owes each one's binding to this organization (`Computer.bindMachine`). */
function ensureExtras(sql: Sql, now: number, count: number): void {
  const have = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM machine_extra")[0]!.n;
  for (let i = have; i < count; i += 1) {
    const id = mintId("mc");
    sql.exec("INSERT INTO machine_extra (id, n, created_at) VALUES (?, ?, ?)", id, i + 2, now);
    owed.add(sql, { group: `machine:${id}`, key: `bindMachine:${id}`, call: "Computer.bindMachine", body: { machine: id } });
  }
}

/** `Computer.bindMachine` answered: the extra is the organization's, and may be told of changes. */
export function extraBound(sql: Sql, id: string): void {
  sql.exec("UPDATE machine_extra SET bound = 1 WHERE id = ?", id);
}

/** The extras bound to the organization, machine 2 first: those a change to the organization's state reaches. */
export function boundExtras(sql: Sql): string[] {
  return sql.exec<{ id: string }>("SELECT id FROM machine_extra WHERE bound = 1 ORDER BY n").map((row) => row.id);
}

/**
 * Every machine, the first one first: its number, its kind (the first machine; an always-on or burst extra; or an
 * extra the numbers no longer reach), and its state as its Computer last published it (`machine`), or null before.
 */
export function machines(sql: Sql, org: string): OrgMachine[] {
  const { alwaysOn, burst } = machinesSettings(sql);
  const stateOf = (id: string) => sql.exec<{ state: string }>("SELECT state FROM machine WHERE id = ?", id)[0]?.state ?? null;
  const kindOf = (n: number): OrgMachine["kind"] => (n - 1 <= alwaysOn ? "alwaysOn" : n - 1 <= alwaysOn + burst ? "burst" : "unused");
  const first: OrgMachine = { id: org, n: 1, kind: "main", state: stateOf(org) };
  const rest = sql
    .exec<{ id: string; n: number }>("SELECT id, n FROM machine_extra ORDER BY n")
    .map((row): OrgMachine => ({ id: row.id, n: row.n, kind: kindOf(row.n), state: stateOf(row.id) }));
  return [first, ...rest];
}
