// One object's move to another object of its class (design 029, "move existing session objects beside the hosts"): a reservation and one decision stored at the source A, a copy
// taken while A serves, a target B that serves only on A's commit, and a forwarding record kept for good.
import { movedRefusal, refused, UNBOUND } from "../object-moved.js";
/** The one temporary answer: a target with a whole copy and no word from its source, after its one ask. A 503 to the caller; never replayed by the resolver. */
export const TEMPORARY = "object_temporarily_unavailable";
/** Reached by id and never bound: nothing may run, and there is no name to send the caller back to. */
export const NEVER_BOUND = "object_never_bound";
/** Every joiner of the one ask waits until this long after it was issued, and no longer. */
export const PROBE_MS = 350;
import { alarms } from "../durable/alarms.js";
import type { Sql } from "../durable/sql.js";

export const RELOC_PURPOSE = "reloc";
const ABANDONED_MS = 20_000;
const WATCH_MS = 5_000;
/** A target held on something its source cannot explain looks again this often: it is to be seen, not to spin. */
const HELD_WATCH_MS = 60_000;
const REPAIR_RETRY_MS = 5_000;
const MAX_DISCARDS = 6;
const PAGE_BYTES = 4 * 1024 * 1024;

export interface Identity {
  kind: string;
  name: string;
  org: string | null;
}
export interface Reservation extends Identity {
  source: string;
  generation: number;
  attempt: string;
  target: string;
  city: string | null;
  at: number;
  asked: number;
  /** Every earlier owner of these rows, oldest first, ending with the source of this move. */
  predecessors: string[];
}
export interface Decision {
  attempt: string;
  generation: number;
  target: string;
  decision: "commit" | "cancel";
  at: number;
  why?: string;
  /** The revision the committed copy is of. */
  rev?: number;
  /** The one copy a commit is of (the target's asking key). A commit without it is taken by no target. */
  key?: string;
}
export interface Binding extends Identity {
  source: string;
  generation: number;
  attempt: string;
  state: "prepared" | "active" | "cancelled";
  copiedRev: number | null;
  /** Whole copies taken so far: a new copy is a new thing to ask about. */
  copy: number;
  discards: number;
  at: number;
  activeAt?: number;
  why?: string;
  /** Every earlier owner, kept for good. */
  predecessors?: string[];
  /** The earlier owners whose forwarding record does not yet name this object: owed from the moment this object is active. */
  repair?: string[];
}
export type CommitAnswer = { ok: true; decision: Decision } | { ok: false; code: "busy" | "changed" | "schema" | "retired" | "key" | "no_reservation"; rev?: number; inflight?: number; why?: string };
export interface Table { name: string; columns: string[]; ddl: string }
export interface Cursor { t: number; after: number }
export type Batch = { ok: true; tables?: Table[]; schema: number; shape: string; rev: number; parts: { t: number; rows: unknown[][] }[]; next: Cursor | null } | { ok: false; decision: Decision | null };
export interface RelocSource {
  relocBatch(attempt: string, cursor: Cursor | null): Promise<Batch>;
  relocCommit(attempt: string, copiedRev: number, shape: string, key: string): Promise<CommitAnswer>;
  relocCancel(attempt: string, why: string, target?: string): Promise<Decision | null>;
  relocDecision(attempt: string, retire?: string): Promise<{ decision: Decision | null; reserved: boolean; retired?: boolean }>;
  relocRewrite(to: string, generation: number): Promise<{ ok: boolean; forward: { to: string; generation: number } | null }>;
}
/** Where a target heard its source: a page, its commit, its own watch, a caller at its door, or the ask that opens a pull. */
export type Heard = "page" | "commit" | "watch" | "door" | "pull";
export interface PullReport {
  /** `held`: the target keeps what it has and serves nothing, on an answer of its source it cannot explain (`move.target_held`). Not a cancellation. */
  outcome: "active" | "cancelled" | "held" | "already";
  discards: number;
  reasons: string[];
  pages: number;
  rows: number;
  ms: number;
  copyMs: number;
  commitMs: number;
  commitAskedAt?: number;
  activeAt?: number;
}

/** Alarm rows a copy does not depend on, by table: the purpose whose changes do not raise the revision. */
const DERIVED: Record<string, string> = { _alarm: RELOC_PURPOSE, alarms: "owed" };
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const sized = (value: unknown) => (value instanceof ArrayBuffer ? value.byteLength : value === null ? 1 : String(value).length);
/** The schema steps this object has run: a copy is only taken between objects at the same one. */
const schemaOf = (sql: SqlStorage): number => {
  if (![...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'")].length) return 0;
  return [...sql.exec<{ applied: number }>("SELECT applied FROM _migrations WHERE k = 1")][0]?.applied ?? 0;
};
/**
 * What a page's indexes mean: the schema steps run, and every carried table with its columns, in the order pages count
 * them. A table made or a step run changes no row and so no revision; it changes this.
 */
const shapeOf = (sql: SqlStorage, tables: Table[]): string => {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(tables.map((table) => [table.name, table.columns, table.ddl]))) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return `${schemaOf(sql)}:${tables.length}:${hash.toString(16)}`;
};
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * The tables a copy carries: all but SQLite's own, the platform's, the move's and the schema count. The count says which
 * steps made THIS object's tables: it is never copied over, wiped or cleared, or the steps would run again over tables that exist.
 */
function carried(sql: SqlStorage): Table[] {
  return [...sql.exec<{ name: string; sql: string | null }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name = 'sqlite_sequence', name")]
    .filter(({ name }) => name !== "_reloc" && name !== "_migrations" && !name.startsWith("_cf_") && (!name.startsWith("sqlite_") || name === "sqlite_sequence"))
    .map(({ name, sql: ddl }) => ({ name, ddl: ddl ?? "", columns: [...sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${name.replaceAll("'", "''")}') ORDER BY cid`)].map((row) => row.name) }));
}

export class Reloc {
  /** Wrapped calls and tracked promises not yet settled on this instance. */
  inflight = 0;
  /** Set with the commit: nothing this instance still has in flight may run a method again. */
  fenced = false;
  private pulling: Promise<PullReport> | null = null;
  reservation: Reservation | null;
  forward: { to: string; generation: number } | null;
  binding: Binding | null;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly sql: SqlStorage,
    private readonly db: Sql,
    private readonly hooks: {
      identity(): Identity | null;
      source(id: string): RelocSource;
      /** B became the owner: whatever the instance holds in memory is read again from the rows. */
      reopen(): void;
      /** A stored its commit: what must stop with it (a Computer's host sockets). */
      committed?(): void;
      /** Why this object is not at rest (a turn open, an entry waiting), or null. Read at the reservation and again at the commit. */
      busy?(): string | null;
    },
  ) {
    // An object no move has touched has no table of the move's and no trigger on its own: it pays this one read when it starts.
    this.made = [...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_reloc'")].length > 0;
    if (this.made) this.triggers();
    this.reservation = this.read<Reservation>("reservation");
    this.forward = this.read<{ to: string; generation: number }>("forward");
    this.binding = this.read<Binding>("binding");
  }

  private made: boolean;
  /** The move's table and the revision's triggers, made when a move first writes here (a reservation, a binding, a record kept). */
  private ensure(): void {
    if (this.made) return;
    this.sql.exec("CREATE TABLE IF NOT EXISTS _reloc (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO _reloc (key, value) VALUES ('rev', '0')");
    this.made = true;
    this.triggers();
  }
  /** The revision: every change to every carried table raises it inside the change's own transaction. Run again when a table appears. */
  triggers(): void {
    if (!this.made) return;
    for (const { name } of carried(this.sql)) {
      if (name === "sqlite_sequence") continue;
      for (const on of ["INSERT", "UPDATE", "DELETE"]) {
        // The move's own alarm row is not the object's state: a reservation renewed, or its watch firing, changes nothing a copy carries
        // (the target drops that row), so it does not make a copy stale. Nor is a Computer's `owed` row, which only repeats the earliest
        // time of the shared table and is written again when the target opens. Every other row of these tables counts.
        const own = DERIVED[name];
        if (own) {
          this.sql.exec(`DROP TRIGGER IF EXISTS ${quoted(`_reloc_${on}_${name}`)}`);
          this.sql.exec(`CREATE TRIGGER IF NOT EXISTS ${quoted(`_reloc_own_${on}_${name}`)} AFTER ${on} ON ${quoted(name)} WHEN ${on === "DELETE" ? "OLD" : "NEW"}.purpose <> '${own}' BEGIN UPDATE _reloc SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev'; END`);
          continue;
        }
        this.sql.exec(`CREATE TRIGGER IF NOT EXISTS ${quoted(`_reloc_${on}_${name}`)} AFTER ${on} ON ${quoted(name)} BEGIN UPDATE _reloc SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev'; END`);
      }
    }
  }
  /** What says whose rows these were, kept when the rows themselves are deleted: a deleted object reached through an old id must still answer as itself, empty. */
  kept(): { key: string; value: string }[] {
    if (!this.made) return [];
    return this.sql.exec<{ key: string; value: string }>("SELECT key, value FROM _reloc WHERE key IN ('binding', 'name', 'forward', 'purged') OR key LIKE 'decision:%'").toArray();
  }
  restore(rows: { key: string; value: string }[]): void {
    if (rows.length) this.ensure();
    for (const row of rows) this.sql.exec("INSERT INTO _reloc (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", row.key, row.value);
    this.forward = this.read("forward");
    this.binding = this.read("binding");
    // The repair an owner still owes is in its binding, kept; the alarm that retries it went with the rows, and is set again here,
    // in the same step. A deleted owner goes on telling its earlier ids who it is, and cannot be left until they have all answered.
    if (!this.forward && this.binding?.state === "active" && this.binding.repair?.length) alarms.set(this.db, RELOC_PURPOSE, Date.now() + REPAIR_RETRY_MS);
  }
  private read<T>(key: string): T | null {
    if (!this.made) return null;
    const row = [...this.sql.exec<{ value: string }>("SELECT value FROM _reloc WHERE key = ?", key)][0];
    return row ? (JSON.parse(row.value) as T) : null;
  }
  private write(key: string, value: unknown) {
    if (value === null && !this.made) return;
    this.ensure();
    if (value === null) this.sql.exec("DELETE FROM _reloc WHERE key = ?", key);
    else this.sql.exec("INSERT INTO _reloc (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }
  rev(): number {
    if (!this.made) return 0;
    return Number([...this.sql.exec<{ value: string }>("SELECT value FROM _reloc WHERE key = 'rev'")][0]?.value ?? 0);
  }

  /** Before a method runs: an object that does not serve these rows refuses, and does nothing else. */
  door(): string | null {
    if (this.forward) return movedRefusal(this.forward.to, this.forward.generation);
    if (this.binding?.state === "prepared") return TEMPORARY;
    if (this.binding?.state === "cancelled") return UNBOUND;
    // An instance a by-id call started (a target's pull, a repair) has no name of its own: what the rows say decides.
    if (!this.binding && !this.owner() && !this.hooks.identity()) return NEVER_BOUND;
    return null;
  }
  /** What one ask is about. A new copy, or anything else that differs, is another ask. */
  private asking(): string | null {
    const bound = this.binding;
    if (bound?.state !== "prepared" || bound.copiedRev === null) return null;
    return [bound.source, bound.attempt, bound.generation, this.ctx.id.toString(), bound.copiedRev, bound.copy].join("|");
  }
  /** A's reading of a key: one of this reservation's copies (and of this revision, when one is named), or not a key at all. */
  private fits(reserved: Reservation, key: unknown, copiedRev?: number): key is string {
    const head = `${[this.ctx.id.toString(), reserved.attempt, reserved.generation, reserved.target].join("|")}|`;
    if (typeof key !== "string" || !key.startsWith(head)) return false;
    const rest = /^(\d+)\|\d+$/.exec(key.slice(head.length));
    return !!rest && (copiedRev === undefined || Number(rest[1]) === copiedRev);
  }
  private probing: { key: string; deadline: number; done: Promise<void> } | null = null;
  /** Asks issued by this instance, and callers that waited on one. */
  probes = 0;
  joined = 0;
  /**
   * B, called while it holds a whole copy and no word. It asks A for the decision once per copy: the ask is stored as spent
   * before it is issued, so a restart does not ask again; everyone who arrives while it is out waits on the same promise to
   * the same instant. Whatever comes back is only acted on if B is still prepared on that very copy.
   */
  async settle(): Promise<void> {
    const key = this.asking();
    if (!key) return;
    if (this.probing?.key !== key) {
      if (this.read<string>("probe") === key) return;
      this.write("probe", key);
      this.probes++;
      const bound = this.binding!;
      const done = this.hooks.source(bound.source).relocDecision(bound.attempt).then(
        (said) => this.heard("door", said),
        () => undefined,
      );
      this.probing = { key, deadline: Date.now() + PROBE_MS, done };
    }
    this.joined++;
    const { deadline, done } = this.probing!;
    await Promise.race([done, sleep(Math.max(0, deadline - Date.now()))]);
  }
  /**
   * A's decision arrives at B (a page, the commit, the watch, the door's ask, a pull). Synchronous: the state is read and
   * changed in one step. A decision is taken or it is held on; it is never a reason to drop a copy unless it is A's cancel.
   */
  private receive(where: Heard, decision: Decision | null): void {
    const bound = this.binding;
    if (!decision || bound?.state !== "prepared") return;
    const mine = decision.attempt === bound.attempt && decision.target === this.ctx.id.toString();
    // A cancel is about the reservation, not about a copy: it is taken with no copy, or half of one. Generation 0 is A's tombstone
    // for an attempt it never reserved (or no longer knows the reservation of): the same attempt and target, decided.
    if (mine && decision.decision === "cancel" && (decision.generation === bound.generation || decision.generation === 0)) return this.clear(decision.why ?? "cancelled");
    // A commit is about one whole copy, named by its key: exactly the one this object holds, at the revision A decided on.
    // A commit with no key, or another's, activates nothing.
    const key = this.asking();
    if (mine && decision.decision === "commit" && key !== null && decision.key === key && decision.generation === bound.generation && decision.rev === bound.copiedRev) return this.activate();
    this.hold(where, `unmatched_${decision.decision}`, decision);
  }
  /** What A says of the attempt, with or without a decision. With neither a decision nor a reservation a whole copy is kept: nothing explains it. */
  private heard(where: Heard, said: { decision: Decision | null; reserved: boolean }): void {
    if (said.decision) return this.receive(where, said.decision);
    const bound = this.binding;
    if (said.reserved || bound?.state !== "prepared") return;
    if (bound.copiedRev !== null) this.hold(where, "no_reservation", null);
    else this.clear("source has no reservation");
  }
  /**
   * The invariant's event. This object stays prepared with what it has, serves nothing, and looks again slowly: it is cleared
   * only by A's cancel or by A giving up the very copy it holds. Said once for each reason and copy, wherever it was heard.
   */
  private hold(where: Heard, why: string, decision: Decision | null): void {
    const bound = this.binding!;
    const mark = `${why}|${this.asking() ?? "no copy"}`;
    if (this.read<string>("held") === mark) return;
    this.write("held", mark);
    console.error(JSON.stringify({ level: "error", event: "move.target_held", why, where, kind: bound.kind, name: bound.name, org: bound.org, attempt: bound.attempt, source: bound.source, target: this.ctx.id.toString(), generation: bound.generation, copiedRev: bound.copiedRev, copy: bound.copy, decision: decision && { decision: decision.decision, generation: decision.generation, target: decision.target, rev: decision.rev ?? null, key: decision.key ?? null } }));
  }
  get held(): string | null {
    return this.read<string>("held");
  }
  /** The name these rows are (or were, or were to be) served under: what a refusal is scoped to. */
  owner(): string | null {
    return this.ctx.id.name ?? this.binding?.name ?? this.read<string>("name");
  }
  /** Work that outlives the call that began it (a spill, an alarm): counted until it settles. */
  track(promise: Promise<unknown>): void {
    this.inflight++;
    const done = () => void this.inflight--;
    promise.then(done, done);
  }
  status() {
    return { id: this.ctx.id.toString(), named: this.ctx.id.name ?? null, made: this.made, rev: this.rev(), shape: shapeOf(this.sql, carried(this.sql)), inflight: this.inflight, repairs: this.repairs, rewrites: this.rewrites, probes: this.probes, joined: this.joined, probeKey: this.asking(), held: this.held, reservation: this.reservation, forward: this.forward, binding: this.binding, decisions: this.made ? [...this.sql.exec<{ key: string; value: string }>("SELECT key, value FROM _reloc WHERE key LIKE 'decision:%'")].map((r) => JSON.parse(r.value) as Decision) : [] };
  }

  // ---- the source, A ---------------------------------------------------------------------------

  reserve(want: { attempt: string; target: string; city: string | null }, now = Date.now()): { ok: true; reservation: Reservation } | { ok: false; code: "reserved" | "moved" | "no_identity" | "not_owner" | "decided" | "busy"; decision?: Decision; why?: string; to?: string } {
    // An attempt that was decided stays decided: the same tuple arriving late, or again, is told so and reserves nothing.
    const decided = this.read<Decision>(`decision:${want.attempt}`);
    if (decided) return { ok: false, code: "decided", decision: decided };
    if (this.forward) return { ok: false, code: "moved", to: this.forward.to };
    if (this.binding && this.binding.state !== "active") return { ok: false, code: "not_owner" };
    if (this.reservation) return this.reservation.attempt === want.attempt && this.reservation.target === want.target ? { ok: true, reservation: this.reservation } : { ok: false, code: "reserved" };
    const identity = this.hooks.identity();
    if (!identity) return { ok: false, code: "no_identity" };
    // Kept with the rows: the target reaches this object by id, and an instance started that way is not told its name.
    if (!this.read("name")) this.write("name", identity.name);
    // The earlier owners all name this object before it may be left: no chain grows past the one being repaired.
    if (this.binding?.repair?.length) return { ok: false, code: "busy", why: `repair:${this.binding.repair.length}` };
    // At rest means nothing counted is running either: a call that has answered the host and not yet its caller is work.
    if (this.inflight > 0) return { ok: false, code: "busy", why: `inflight:${this.inflight}` };
    const busy = this.hooks.busy?.();
    if (busy) return { ok: false, code: "busy", why: busy };
    const generation = (this.binding?.generation ?? 0) + 1;
    // The move's table, and a trigger on every table this object has by now (one made on first use since it started too).
    this.ensure();
    this.triggers();
    this.reservation = { ...identity, source: this.ctx.id.toString(), generation, attempt: want.attempt, target: want.target, city: want.city, at: now, asked: now, predecessors: [...(this.binding?.predecessors ?? []), this.ctx.id.toString()] };
    this.write("reservation", this.reservation);
    alarms.set(this.db, RELOC_PURPOSE, now + ABANDONED_MS);
    return { ok: true, reservation: this.reservation };
  }
  private asked(attempt: string): boolean {
    if (!this.reservation || this.reservation.attempt !== attempt) return false;
    this.reservation = { ...this.reservation, asked: Date.now() };
    this.write("reservation", this.reservation);
    return true;
  }
  /** Rows of every table from the cursor on, as many as fit one answer: a small object is one call. */
  batch(attempt: string, cursor: Cursor | null): Batch {
    if (!this.asked(attempt)) return { ok: false, decision: this.read<Decision>(`decision:${attempt}`) };
    const tables = carried(this.sql);
    const parts: { t: number; rows: unknown[][] }[] = [];
    let bytes = 0;
    let next: Cursor | null = null;
    scan: for (let t = cursor?.t ?? 0; t < tables.length; t++) {
      const table = tables[t]!;
      const rows: unknown[][] = [];
      for (const row of this.sql.exec(`SELECT rowid, ${table.columns.map(quoted).join(", ")} FROM ${quoted(table.name)} WHERE rowid > ? ORDER BY rowid`, t === cursor?.t ? cursor.after : 0).raw()) {
        const size = row.reduce((sum: number, value) => sum + sized(value), 0);
        if (bytes && bytes + size > PAGE_BYTES) {
          next = { t, after: rows.length ? Number(rows.at(-1)![0]) : t === cursor?.t ? cursor.after : 0 };
          if (rows.length) parts.push({ t, rows });
          break scan;
        }
        rows.push(row);
        bytes += size;
      }
      if (rows.length) parts.push({ t, rows });
    }
    // Read in one synchronous step with the revision: the copy is of this revision or it is discarded.
    return { ok: true, ...(cursor ? {} : { tables }), schema: schemaOf(this.sql), shape: shapeOf(this.sql, tables), rev: this.rev(), parts, next };
  }
  /** The one decision. Synchronous from the checks to the store: nothing can run between them. */
  commit(attempt: string, copiedRev: number, shape: string, key: string): CommitAnswer {
    const stored = this.read<Decision>(`decision:${attempt}`);
    if (stored) return { ok: true, decision: stored };
    const reserved = this.reservation;
    if (!reserved || reserved.attempt !== attempt) return { ok: false, code: "no_reservation" };
    // The key names one copy of this reservation at this revision, or the commit is of nothing: refused, and nothing is recorded under it.
    if (!this.fits(reserved, key, copiedRev)) return { ok: false, code: "key" };
    // A copy the target was told is given up stays given up: its commit, however late, is refused.
    if (this.retired(attempt).includes(key)) return { ok: false, code: "retired" };
    // A refusal is for good too: the target gives the copy up on it, and no second commit for the same copy is taken.
    const refuse = (answer: CommitAnswer): CommitAnswer => (this.retire(attempt, key), answer);
    if (this.inflight > 0) return refuse({ ok: false, code: "busy", inflight: this.inflight });
    const busy = this.hooks.busy?.();
    if (busy) return refuse({ ok: false, code: "busy", why: busy });
    const rev = this.rev();
    if (rev !== copiedRev) return refuse({ ok: false, code: "changed", rev });
    // The copy was of tables in this shape: a step run or a table made since changed no revision, and is not committed over.
    if (shapeOf(this.sql, carried(this.sql)) !== shape) return refuse({ ok: false, code: "schema" });
    const decision: Decision = { attempt, generation: reserved.generation, target: reserved.target, decision: "commit", at: Date.now(), rev, key };
    this.ctx.storage.transactionSync(() => {
      this.write(`decision:${attempt}`, decision);
      this.write("forward", { to: reserved.target, generation: reserved.generation });
      this.write("reservation", null);
      this.write(`retired:${attempt}`, null);
    });
    this.forward = { to: reserved.target, generation: reserved.generation };
    this.reservation = null;
    this.fenced = true;
    void this.ctx.storage.deleteAlarm();
    this.hooks.committed?.();
    return { ok: true, decision };
  }
  /** With `target`, an attempt this object never reserved is decided too (a tombstone): its reservation arriving late is told so. */
  cancel(attempt: string, why: string, target?: string): Decision | null {
    const stored = this.read<Decision>(`decision:${attempt}`);
    if (stored) return stored;
    const reserved = this.reservation;
    if (!reserved || reserved.attempt !== attempt) {
      if (!target) return null;
      const tombstone: Decision = { attempt, generation: 0, target, decision: "cancel", at: Date.now(), why };
      this.write(`decision:${attempt}`, tombstone);
      return tombstone;
    }
    const decision: Decision = { attempt, generation: reserved.generation, target: reserved.target, decision: "cancel", at: Date.now(), why };
    this.ctx.storage.transactionSync(() => {
      this.write(`decision:${attempt}`, decision);
      this.write("reservation", null);
      this.write(`retired:${attempt}`, null);
    });
    this.reservation = null;
    alarms.clear(this.db, RELOC_PURPOSE);
    return decision;
  }
  decision(attempt: string, retire?: string) {
    return this.decided(attempt, retire);
  }
  private retired(attempt: string): string[] {
    return this.read<string[]>(`retired:${attempt}`) ?? [];
  }
  private retire(attempt: string, key: string): void {
    const gone = this.retired(attempt);
    if (!gone.includes(key)) this.write(`retired:${attempt}`, [...gone, key]);
  }
  /**
   * The one answer to "is there a decision?". Synchronous, as `commit` is, so one of the two runs first. Asked for a copy the
   * target holds (`retire`, its key): with no decision that copy is given up here, in the same step as the answer, and its
   * commit is refused from then on. So a commit still on its way and this answer cannot both win, and the target is told which did.
   */
  private decided(attempt: string, retire?: string) {
    const decision = this.read<Decision>(`decision:${attempt}`);
    const reserved = this.reservation?.attempt === attempt;
    // Only a copy of the reservation this object holds can be given up: any other ask is answered and changes nothing.
    if (decision || !retire || !reserved || !this.fits(this.reservation!, retire)) return { decision, reserved };
    this.retire(attempt, retire);
    return { decision, reserved, retired: true };
  }

  // ---- the target, B ---------------------------------------------------------------------------

  prepare(from: Reservation, now = Date.now(), soon = false): { ok: true } | { ok: false; code: string } {
    if (this.binding) return this.binding.attempt === from.attempt ? { ok: true } : { ok: false, code: "bound" };
    if (this.ctx.id.name || this.ctx.id.toString() !== from.target) return { ok: false, code: "not_the_target" };
    this.binding = { kind: from.kind, name: from.name, org: from.org, source: from.source, generation: from.generation, attempt: from.attempt, state: "prepared", copiedRev: null, copy: 0, discards: 0, at: now, predecessors: from.predecessors, repair: [...from.predecessors] };
    // The binding, the repair it will owe and the watch are stored before any row is asked for, and long before A is asked to commit.
    this.write("binding", this.binding);
    if (soon) void this.ctx.storage.setAlarm(Date.now() + 1);
    else this.watch();
    return { ok: true };
  }
  pull(): Promise<PullReport> {
    this.pulling ??= this.pullOnce().finally(() => (this.pulling = null));
    return this.pulling;
  }
  private async pullOnce(): Promise<PullReport> {
    const began = Date.now();
    const report: PullReport = { outcome: "held", discards: 0, reasons: [], pages: 0, rows: 0, ms: 0, copyMs: 0, commitMs: 0 };
    const end = (outcome: PullReport["outcome"]) => ({ ...report, outcome, ms: Date.now() - began });
    let bound = this.binding;
    if (!bound || bound.state !== "prepared") return end(bound?.state === "active" ? "already" : "cancelled");
    const source = this.hooks.source(bound.source);
    for (;;) {
      // A copy this object already holds may have been committed to (the answer lost, the instance lost in the ask): the
      // source is asked before a row of it is replaced. With no decision the old copy is given up, and its key with it,
      // before the first page: a late commit for it then finds nothing to activate.
      if (bound.copiedRev !== null) {
        const key = this.asking()!;
        const said = await source.relocDecision(bound.attempt, key);
        this.heard("pull", said);
        const now = this.binding as Binding | null;
        if (now?.state !== "prepared" || now.attempt !== bound.attempt) return now?.state === "active" ? this.report(report, began) : end("cancelled");
        // The copy is let go only on the source's word that its commit can no longer win; without that word it is kept, said, and asked about again by the watch.
        if (!said.retired || this.asking() !== key) {
          if (!said.decision && said.reserved) this.hold("pull", "no_retirement", null);
          return end("held");
        }
        bound = { ...now, copiedRev: null };
        this.ctx.storage.transactionSync(() => {
          this.write("binding", bound);
          this.write("held", null);
        });
        this.binding = bound;
      }
      const copyBegan = Date.now();
      let tables: Table[] = [];
      let rev = -1;
      let shape = "";
      let stale: string | null = null;
      let sequences = false;
      for (let cursor: Cursor | null = null; ; ) {
        const got: Batch = await source.relocBatch(bound.attempt, cursor);
        report.pages++;
        // A cancel can arrive while a page is out (the watch, a late reply): the page is then nobody's, and is not written.
        const now = this.binding as Binding | null;
        if (now?.state !== "prepared" || now.attempt !== bound.attempt) return now?.state === "active" ? this.report(report, began) : end("cancelled");
        if (!got.ok) {
          // No page: A decided, or has no reservation. This object holds no whole copy here (the last was given up on A's word),
          // so a cancel or a missing reservation clears it; a commit it cannot take is never a reason to clear: it stays, held, to be seen.
          this.heard("page", { decision: got.decision, reserved: false });
          const after = (this.binding as Binding | null)?.state;
          return after === "active" ? this.report(report, began) : end(after === "prepared" ? "held" : "cancelled");
        }
        if (got.tables) {
          // The rows fit the tables of one schema step: a source at another (mid-rollout) is asked again later, and nothing is written.
          if (got.schema !== schemaOf(this.sql)) {
            stale = `schema: source ${got.schema}, target ${schemaOf(this.sql)}`;
            break;
          }
          tables = got.tables;
          rev = got.rev;
          shape = got.shape;
          // A table A has and B has not (made on first use there) is made here as A made it, and counted like the rest.
          for (const table of tables) if (table.ddl && table.name !== "sqlite_sequence") this.sql.exec(table.ddl.replace(/^CREATE TABLE (?!IF NOT EXISTS)/i, "CREATE TABLE IF NOT EXISTS "));
          this.triggers();
          this.wipe(tables.map((t) => t.name));
        } else if (got.rev !== rev) {
          stale = "changed during the copy";
          break;
        } else if (got.shape !== shape) {
          // The page's table indexes are of other tables than the first page's: nothing of it is written.
          stale = "schema changed during the copy";
          break;
        }
        this.ctx.storage.transactionSync(() => {
          for (const part of got.parts) {
            const table = tables[part.t]!;
            // Rows copied into a table with AUTOINCREMENT made B its own counters: A's replace them whole.
            if (table.name === "sqlite_sequence" && !sequences) {
              this.sql.exec("DELETE FROM sqlite_sequence");
              sequences = true;
            }
            const insert = `INSERT INTO ${quoted(table.name)} (rowid, ${table.columns.map(quoted).join(", ")}) VALUES (${["?", ...table.columns.map(() => "?")].join(", ")})`;
            for (const row of part.rows) this.sql.exec(insert, ...row);
            report.rows += part.rows.length;
          }
        });
        if (!got.next) break;
        cursor = got.next;
      }
      report.copyMs += Date.now() - copyBegan;
      let why = stale ?? "";
      if (!stale) {
        // The copied alarm table is A's: its move purpose is not B's, whose watch stays armed until it is active.
        this.sql.exec("DELETE FROM _alarm WHERE purpose = ?", RELOC_PURPOSE);
        this.watch();
        bound = { ...bound, copiedRev: rev, copy: bound.copy + 1, discards: report.discards };
        this.binding = bound;
        this.write("binding", bound);
        const asked = Date.now();
        report.commitAskedAt = asked;
        const key = this.asking()!;
        const answer = await source.relocCommit(bound.attempt, rev, shape, key);
        report.commitMs += Date.now() - asked;
        // A decision A stored is taken (its commit of this very copy, its cancel) or held on. No reservation and no decision,
        // or a key A will not read, explain nothing: the whole copy is kept and said, never cleared and never called a cancellation.
        if (answer.ok) this.receive("commit", answer.decision);
        else if (answer.code === "no_reservation") this.hold("commit", "no_reservation", null);
        else if (answer.code === "key") this.hold("commit", "key_refused", null);
        if (answer.ok || answer.code === "no_reservation" || answer.code === "key") {
          const after = (this.binding as Binding | null)?.state;
          return after === "active" ? this.report(report, began) : end(after === "prepared" ? "held" : "cancelled");
        }
        why = answer.why ? `busy: ${answer.why}` : answer.code;
      }
      // Refused or stale: this copy will never be committed to. It is given up here, before anything is waited for.
      if ((this.binding as Binding | null)?.state !== "prepared" || this.binding!.attempt !== bound.attempt) return end("cancelled");
      bound = { ...this.binding!, copiedRev: null };
      this.binding = bound;
      this.write("binding", bound);
      report.discards++;
      report.reasons.push(why);
      if (report.discards >= MAX_DISCARDS) {
        // A's answer decides: its cancel clears this object; no word at all leaves nothing here to keep (the copy was given up
        // above); a commit, which no copy here can be of, is held on.
        const said = await source.relocCancel(bound.attempt, "discards");
        this.receive("pull", said);
        if ((this.binding as Binding | null)?.state === "prepared" && !said) this.clear("discards");
        const after = (this.binding as Binding | null)?.state;
        return after === "active" ? this.report(report, began) : end(after === "prepared" ? "held" : "cancelled");
      }
      await sleep(why.startsWith("busy") ? 40 : 10);
    }
  }
  private report(report: PullReport, began: number): PullReport {
    return { ...report, outcome: "active", activeAt: this.binding?.activeAt, ms: Date.now() - began };
  }
  private wipe(tables: string[]) {
    this.ctx.storage.transactionSync(() => {
      for (const name of tables) this.sql.exec(`DELETE FROM ${quoted(name)}`);
    });
  }
  /** B's watch: the platform's alarm itself. The copied alarm rows are A's and run only once B is active. */
  private watch(): void {
    void this.ctx.storage.setAlarm(Date.now() + (this.held ? HELD_WATCH_MS : WATCH_MS));
  }
  private activate(): void {
    const bound = this.binding!;
    this.binding = { ...bound, state: "active", activeAt: Date.now() };
    this.ctx.storage.transactionSync(() => {
      this.write("binding", this.binding);
      this.write("held", null);
    });
    this.sql.exec("DELETE FROM _alarm WHERE purpose = ?", RELOC_PURPOSE);
    this.hooks.reopen();
    if (!this.binding.repair?.length) return;
    // The repair is owed by rows stored before the commit; it runs now, and from the alarm until every record has answered.
    alarms.set(this.db, RELOC_PURPOSE, Date.now() + REPAIR_RETRY_MS);
    const run = this.repair();
    this.track(run);
    this.ctx.waitUntil(run);
  }
  /** The owner tells each earlier owner to name it. Any order, any number of times: a record only ever moves to a later generation. */
  repairs = 0;
  async repair(): Promise<void> {
    const bound = this.binding;
    if (bound?.state !== "active" || !bound.repair?.length) return;
    const me = this.ctx.id.toString();
    await Promise.all(
      bound.repair.map(async (id) => {
        this.repairs++;
        const said = await this.hooks.source(id).relocRewrite(me, bound.generation).catch(() => null);
        if (!said?.ok) return;
        const now = this.binding;
        if (now?.state !== "active" || now.generation !== bound.generation) return;
        this.binding = { ...now, repair: (now.repair ?? []).filter((left) => left !== id) };
        this.write("binding", this.binding);
      }),
    );
    if (this.binding?.repair?.length) alarms.set(this.db, RELOC_PURPOSE, Date.now() + REPAIR_RETRY_MS);
  }
  /** An earlier owner hears who owns its rows now. The route is the only thing changed, and only forwards in time; the decisions stay as they were stored. */
  rewrites = 0;
  rewrite(to: string, generation: number): { ok: boolean; forward: { to: string; generation: number } | null } {
    if (!this.forward) return { ok: false, forward: null };
    // Two owners of one generation cannot both be right: the record keeps the one its own decision (or an earlier repair) named, and says no.
    if (generation === this.forward.generation && to !== this.forward.to) return { ok: false, forward: this.forward };
    if (generation > this.forward.generation) {
      this.forward = { to, generation };
      this.write("forward", this.forward);
      this.rewrites++;
    }
    // The owner is active and says so itself: the rows left here are a copy nobody reads. They go once; the record, the name and the decisions stay.
    if (generation >= this.forward.generation && !this.read("purged")) this.purge();
    return { ok: true, forward: this.forward };
  }
  private purge(): void {
    const began = Date.now();
    let rows = 0;
    this.ctx.storage.transactionSync(() => {
      for (const { name } of carried(this.sql)) {
        if (name === "sqlite_sequence") continue;
        rows += this.sql.exec(`DELETE FROM ${quoted(name)}`).rowsWritten;
      }
      this.write("purged", { at: began, rows });
    });
    void this.ctx.storage.deleteAlarm();
  }
  /** The move's purpose on an owner's alarm: a reservation nobody reads, and the repair still owed. */
  async due(): Promise<void> {
    this.abandoned();
    await this.repair();
  }
  private clear(why: string) {
    const bound = this.binding;
    if (!bound) return;
    this.wipe(carried(this.sql).map((t) => t.name).filter((name) => name !== "sqlite_sequence"));
    this.binding = { ...bound, state: "cancelled", why };
    this.write("binding", this.binding);
    this.write("held", null);
    // Nothing is left to watch for: a cancelled target is a record, and wakes for nothing.
    void this.ctx.storage.deleteAlarm();
  }
  /**
   * The object is deleted (its session is). A reservation it holds is decided first, as a cancel, in the rows that are kept:
   * the target that asks next (a page, the decision, a commit) is told so, also after a restart, and the same attempt can
   * never reserve again.
   */
  destroyed(): { key: string; value: string }[] {
    if (this.reservation) this.cancel(this.reservation.attempt, "destroyed");
    return this.kept();
  }

  // ---- the alarm, either side --------------------------------------------------------------------

  /** Whether the alarm is the object's own: read in the alarm's own step, so nothing is waited for before the owner's rows are armed. */
  get own(): boolean {
    return !this.forward && this.binding?.state !== "prepared" && this.binding?.state !== "cancelled";
  }
  /** The alarm of an object that is not its own (`own` is false): a prepared target's look; a forwarding or cancelled one has nothing to do. */
  async alarm(): Promise<boolean> {
    if (this.forward) return true;
    const bound = this.binding;
    if (bound?.state === "prepared") {
      // B's look, independent of any caller: A's stored decision settles it; with none, the copy is asked for again
      // and waited for to its end (a look that only began a copy renewed the reservation for ever).
      // The alarm that brought us here is spent, and no claim covers this look: the next one is set before anything is
      // waited for, so an instance lost in the wait below still wakes.
      this.watch();
      const said = await this.hooks.source(bound.source).relocDecision(bound.attempt).catch(() => null);
      // A cancel clears; a commit of this copy activates; no decision and no reservation clears an object with no whole copy
      // and holds one with a whole copy, which nothing but A's own word may drop.
      if (said) this.heard("watch", said);
      if (this.binding?.state === "prepared") {
        this.watch();
        if (said?.reserved) await this.pull().catch(() => undefined);
        if (this.binding?.state === "prepared") this.watch();
      }
      return true;
    }
    if (bound?.state === "cancelled") return true;
    return false;
  }
  /** A's side of the alarm, as a purpose among its own: a reservation nobody asks a page of is cancelled. */
  abandoned(now = Date.now()): void {
    const reserved = this.reservation;
    if (!reserved) return;
    if (now - reserved.asked >= ABANDONED_MS) this.cancel(reserved.attempt, "abandoned");
    else alarms.set(this.db, RELOC_PURPOSE, reserved.asked + ABANDONED_MS);
  }
}

/**
 * Every method of the class passes the door first and is counted while it runs. `open` names the move's own methods;
 * `soft` the ones nobody is answered by (a socket's events): refused there means dropped.
 */
export function guarded<T extends object>(kind: "computer" | "log", prototype: T, of: (self: T) => Reloc | undefined, open: (name: string) => boolean, soft: (name: string) => boolean = () => false): void {
  for (const name of Object.getOwnPropertyNames(prototype)) {
    if (name === "constructor" || open(name)) continue;
    const described = Object.getOwnPropertyDescriptor(prototype, name);
    if (!described || typeof described.value !== "function") continue;
    const method = described.value as (...args: unknown[]) => unknown;
    const run = (self: T, reloc: Reloc, args: unknown[]) => {
      const result = method.apply(self, args);
      if (result instanceof Promise) reloc.track(result);
      return result;
    };
    const refuse = (reloc: Reloc, code: string) => {
      if (soft(name)) return undefined;
      if (code === NEVER_BOUND) throw new Error(`invariant: a ${kind} object reached by id was never bound`);
      if (code === TEMPORARY) {
        if (name === "fetch") return new Response(null, { status: 503, headers: { "retry-after": "1" } });
        throw new Error(TEMPORARY);
      }
      const reply = refused(kind, reloc.owner()!, code);
      return name === "fetch" ? new Response(null, { status: 409, headers: { "x-opencomputer-object-moved": code, "x-opencomputer-object-name": reply.owner } }) : reply;
    };
    Object.defineProperty(prototype, name, {
      ...described,
      value: function (this: T, ...args: unknown[]) {
        const reloc = of(this);
        if (!reloc) return method.apply(this, args);
        const code = reloc.door();
        if (!code) return run(this, reloc, args);
        if (code !== TEMPORARY || soft(name)) return refuse(reloc, code);
        // A call that would be refused waits, with the others, on the one ask; one that timed out is answered and never run.
        return reloc.settle().then(() => {
          const now = reloc.door();
          return now ? refuse(reloc, now) : run(this, reloc, args);
        });
      },
    });
  }
}

/** What a mover calls on either kind of object. */
export interface Movable extends RelocSource {
  relocStatus(): Promise<{ id: string; forward: { to: string; generation: number } | null; [more: string]: unknown }>;
  relocReserve(want: { attempt: string; target: string; city: string | null }): Promise<ReturnType<Reloc["reserve"]>>;
  relocPrepare(from: Reservation, soon?: boolean): Promise<{ ok: true } | { ok: false; code: string }>;
  relocPull(): Promise<PullReport>;
}
export interface MoveReport {
  attempt: string;
  target: string;
  outcome: PullReport["outcome"] | "busy" | "refused";
  why?: string;
  reserveMs?: number;
  prepareMs?: number;
  pull?: PullReport;
  totalMs: number;
}
/** One object's move as a coordinator drives it: reserve at the owner, prepare the target, and the target pulls. Every step can be asked again with the same tuple. */
export async function moveOne(
  at: (id: string, hint?: string | null) => Pick<Movable, "relocReserve" | "relocPrepare" | "relocPull">,
  /** The owner's door: by name until a reservation is known stored (the receipt), by the receipt's id after. */
  owner: Pick<Movable, "relocReserve">,
  want: { attempt: string; target: string; hint: string | null },
  /** Called with the source's id once its reservation is known stored: what the coordinator keeps before it asks anything of the target. */
  receipt?: (source: string) => void,
): Promise<MoveReport> {
  const began = Date.now();
  const out = (outcome: MoveReport["outcome"], more: Partial<MoveReport> = {}): MoveReport => ({ attempt: want.attempt, target: want.target, outcome, ...more, totalMs: Date.now() - began });
  // An object that has moved names its owner, which is bound (it holds the name): asked there, at most HOPS times.
  let reserved = await owner.relocReserve({ attempt: want.attempt, target: want.target, city: want.hint });
  for (let hop = 0; !reserved.ok && reserved.code === "moved" && reserved.to && hop < 4; hop++) reserved = await at(reserved.to).relocReserve({ attempt: want.attempt, target: want.target, city: want.hint });
  const reserveMs = Date.now() - began;
  // Stored by the coordinator before anything is asked of the target: from here the source may be asked by id.
  if (reserved.ok) receipt?.(reserved.reservation.source);
  if (!reserved.ok) {
    if (reserved.code === "busy") return out("busy", { why: reserved.why, reserveMs });
    if (reserved.code !== "decided") return out("refused", { why: reserved.code, reserveMs });
    if (reserved.decision?.decision !== "commit") return out("cancelled", { why: reserved.decision?.why, reserveMs });
  }
  const target = at(want.target, want.hint);
  const t1 = Date.now();
  if (reserved.ok) {
    const prepared = await target.relocPrepare(reserved.reservation);
    if (!prepared.ok) return out("refused", { why: prepared.code, reserveMs });
  }
  const prepareMs = Date.now() - t1;
  const pull = await target.relocPull();
  return out(pull.outcome, { reserveMs, prepareMs, pull });
}
