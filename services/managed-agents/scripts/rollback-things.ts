// The way back from the step that makes tracks threads with parents (work 174 5.1): what the build
// before this one finds when it opens a store this build has migrated and written to, as after a
// revert deploy. It prints what it finds as PASS or FAIL with ids and counts, and exits 1 on a FAIL.
//
//   npx tsx scripts/rollback-things.ts [--ref <commit of the build before>] [--out <store.sqlite>]
//
// It needs the repository's history: the Org code of `--ref` (default: main at 1ed407a7, the last
// build without the step) is taken with `git archive` into a temporary directory and run beside this
// build's, over one in-memory store:
//
//   1. the build before writes a store (tracks, places, marks, proposals, a Doc, a track whose agent's
//      session is gone, a usage row still owed);
//   2. this build opens it (the step runs), and changes it: a thread placed under another, one marked
//      Done, a need raised, a session made;
//   3. the build before opens it again, reads its feed, and changes it;
//   4. this build opens it once more.
//
// The checks are what a revert relies on (the build before starts, and reads the tracks and places it
// wrote). What is lost or differs is printed under "for the record", and is not a failure.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const flag = (name: string) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};
const ref = flag("--ref") ?? "1ed407a7";
const out = flag("--out");

const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "org-before-"));
execFileSync("sh", ["-c", `git archive ${ref} services/managed-agents/src services/managed-agents/package.json services/managed-agents/tsconfig.json | tar -x -C "${dir}"`], { cwd: resolve(here, "../..") });
const before = join(dir, "services/managed-agents");
symlinkSync(join(here, "node_modules"), join(before, "node_modules"));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const load = async (root: string) => {
  const m = (path: string) => import(pathToFileURL(join(root, "src", path)).href) as Promise<Any>;
  const [migrations, schema, tx, run, feed, summary] = await Promise.all([m("durable/migrations.ts"), m("actors/org/schema.ts"), m("actors/org/tx.ts"), m("actors/org/mutations/run.ts"), m("actors/org/feed.ts"), m("actors/org/summary.ts")]);
  return { migrate: migrations.migrate, STEPS: schema.STEPS, completeFolded: schema.completeFolded, transact: tx.transact, runMutation: run.runMutation, feed: feed.feed, emptySummary: summary.emptySummary };
};
const OLD = await load(before);
const NEW = await load(here);

const db = new DatabaseSync(":memory:");
const bind = (v: unknown) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v) as never;
let depth = 0;
const sql = {
  exec: (query: string, ...params: unknown[]) => db.prepare(query).all(...params.map(bind)) as Any[],
  transaction: <T>(fn: () => T): T => {
    const name = `t${(depth += 1)}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const value = fn();
      db.exec(`RELEASE ${name}`);
      return value;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      depth -= 1;
    }
  },
  arm: () => {},
};

const base = { org: "org_local", admin: false, credential: { id: "c", expiresAt: null } };
const member = (subject: string) => ({ ...base, subject, kind: "member", via: "app", scopes: ["sessions:read", "sessions:write", "work:read", "work:write"], audiences: ["org", `member:${subject}`] });
const agent = (session: string) => ({ ...base, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"], audiences: [] });
const A = member("usr_a");
const sid = (n: number) => `cs_${String(n).padStart(16, "0")}`;
const tid = (n: number) => `trk_${String(n).padStart(16, "0")}`;
let now = Date.now() - 40 * 86_400_000;

type Build = typeof OLD;
/** A mutation as `build` runs it; the reply, refused or not. */
const tryRun = (build: Build, p: unknown, name: string, args: Record<string, unknown>): { ok: boolean; error?: unknown } => {
  now += 60_000;
  try {
    return build.transact(sql, now, (tx: Any) => build.runMutation(tx, p, name, args));
  } catch (error) {
    return { ok: false, error: `threw: ${(error as Error).message}` };
  }
};
const run = (build: Build, p: unknown, name: string, args: Record<string, unknown>) => {
  const reply = tryRun(build, p, name, args);
  if (!reply.ok) throw new Error(`${name} ${JSON.stringify(args)}: ${JSON.stringify(reply)}`);
};
const thread = (build: Build, n: number, o: { parent?: number; track?: number; ran?: boolean; role?: "start" } = {}) => {
  now += 60_000;
  build.transact(sql, now, (tx: Any) => {
    const ran = o.ran === false ? {} : { lastSeq: 12, lastAgentSeq: 9, lastTurn: { id: "turn_1", status: "completed" }, lastText: "Done.", lastActiveAt: new Date(now).toISOString() };
    const s = tx.addSession({
      id: sid(n), owner: "usr_a", origin: { type: "api", client: null, slack: null }, machine: "org_local", role: o.role ?? null,
      createdBy: o.parent ? `agent:${sid(o.parent)}` : "user:usr_a",
      summary: { ...build.emptySummary({}, `Thread ${n}`), ...ran },
      ...(build === NEW ? { parentSession: o.parent ? sid(o.parent) : null } : {}),
    });
    // The build before: a place row, as its create route writes one (sessions.ts).
    if (build === OLD && o.role !== "start") tx.addPlace({ sessionId: s.id, trackId: o.track ? tid(o.track) : null, placedBy: o.parent ? `agent:${sid(o.parent)}` : "user:usr_a", parentSession: o.parent ? sid(o.parent) : null, audience: s.audience });
  });
};

const table = (name: string, key: string) => new Map<string, Record<string, unknown>>(sql.exec(`SELECT * FROM ${name}`).map((r) => [String(r[key]), r]));
const TABLES: [string, string][] = [["session", "id"], ["place", "session_id"], ["track", "id"], ["proposal", "id"], ["doc", "track_id"], ["result", "id"], ["op", "id"]];
const read = () => ({
  tables: new Map(TABLES.map(([name, key]) => [name, table(name, key)])),
  gone: sql.exec("SELECT kind, id FROM gone").map((r) => `${r.kind} ${r.id}`),
  meta: sql.exec("SELECT * FROM meta WHERE k = 1")[0] as Record<string, unknown>,
});
/** What differs between two reads, in the columns the first had: `table id: column, column`. */
const changed = (a: ReturnType<typeof read>, b: ReturnType<typeof read>, skip: string[] = []) => {
  const lines: string[] = [];
  for (const [name, rows] of a.tables) {
    const after = b.tables.get(name)!;
    for (const [id, row] of rows) {
      const now = after.get(id);
      if (!now) lines.push(`${name} ${id}: deleted`);
      else {
        const columns = Object.keys(row).filter((c) => !skip.includes(c) && JSON.stringify(row[c]) !== JSON.stringify(now[c]));
        if (columns.length) lines.push(`${name} ${id}: ${columns.join(", ")}`);
      }
    }
    for (const id of after.keys()) if (!rows.has(id)) lines.push(`${name} ${id}: inserted`);
  }
  for (const g of a.gone) if (!b.gone.includes(g)) lines.push(`gone ${g}: deleted`);
  return lines;
};
/** The feed of the build before, as its client snapshots it: kind and id of every row, and the rows of the kinds it files threads by. */
const oldFeed = () => {
  const rows: { kind: string; id: string }[] = [];
  let after: string | undefined;
  for (let i = 0; i < 100; i += 1) {
    const frame = OLD.feed(sql, now, A, after === undefined ? {} : { after });
    if (frame.reset) throw new Error("the feed of the build before answers reset to a snapshot");
    rows.push(...frame.rows);
    if (!frame.more) break;
    after = frame.cursor;
  }
  return rows as (Record<string, unknown> & { kind: string; id: string })[];
};
const strip = (row: Record<string, unknown>) => {
  const { version: _v, ...rest } = row;
  return JSON.stringify(rest);
};

let failed = 0;
const say = (pass: boolean | null, what: string, detail: string[] = []) => {
  if (pass === false) failed += 1;
  console.log(`${pass === null ? "NOTE" : pass ? "PASS" : "FAIL"}  ${what}`);
  for (const line of detail) console.log(`        ${line}`);
};

// ---------------------------------------------------------------- 1. the build before writes a store
OLD.migrate(sql, OLD.STEPS);
sql.exec("UPDATE meta SET org = 'org_local'");
run(OLD, A, "track.create", { tid: tid(1), agentSessionId: sid(1), name: "Dock", firstInput: "Plan it" });
thread(OLD, 10, { parent: 1, track: 1 });
thread(OLD, 11, { parent: 10, track: 1 });
thread(OLD, 12, { parent: 11, track: 1 });
thread(OLD, 13, { parent: 10 });
thread(OLD, 14, { parent: 1, track: 1 });
run(OLD, agent(sid(1)), "track.set_stand", { tid: tid(1), stand: "Two threads running" });
run(OLD, agent(sid(10)), "thread.attention", { sid: sid(10), what: "Which branch?" });
run(OLD, agent(sid(11)), "thread.ready", { sid: sid(11), what: "The draft is up" });
run(OLD, A, "thread.done", { sid: sid(14), outcome: "merged" });
run(OLD, A, "doc.save", { tid: tid(1), baseRev: 0, text: "Goal", spans: [] });
thread(OLD, 20);
run(OLD, A, "track.create", { tid: tid(2), agentSessionId: sid(2), sid: sid(20) });
run(OLD, A, "thread.done", { sid: sid(20) });
run(OLD, A, "track.done", { tid: tid(2), outcome: "shipped" });
run(OLD, A, "track.create", { tid: tid(3), agentSessionId: sid(3) });
thread(OLD, 30);
thread(OLD, 31);
thread(OLD, 32);
run(OLD, A, "thread.place", { sid: sid(30), trackId: tid(1) });
run(OLD, agent(sid(31)), "proposal.create", { proposalId: "prp_0000000000000001", kind: "move", target: sid(31), what: "It belongs with Dock", args: { trackId: tid(1) } });
run(OLD, agent(sid(32)), "proposal.create", { proposalId: "prp_0000000000000002", kind: "done", target: sid(32), what: "It shipped", args: { outcome: "shipped" } });
run(OLD, agent(sid(1)), "proposal.create", { proposalId: "prp_0000000000000003", kind: "done", target: tid(1), what: "All merged", args: {} });
// A track whose agent's session is gone, with a thread still in it: the step makes a stand-in for it.
run(OLD, A, "track.create", { tid: tid(4), agentSessionId: sid(4), name: "Orphaned" });
thread(OLD, 45, { track: 4 });
sql.exec("DELETE FROM session WHERE id = ?", sid(4));
sql.exec("INSERT INTO gone (kind, id, audience, version, at) VALUES ('session', ?, 'org', (SELECT version FROM meta WHERE k = 1), ?)", sid(4), now);
// Start sessions: one that ran with a thread under it, one that never ran.
thread(OLD, 40, { role: "start" });
thread(OLD, 41, { parent: 40 });
thread(OLD, 50, { role: "start", ran: false });
// A usage row still owed in its session's group, as the build before owes it.
sql.exec("INSERT INTO _owed (grp, call, body, at) VALUES (?, 'usage.created', '{}', ?)", sid(10), now);

const s0 = read();
const feed0 = oldFeed();
const applied0 = sql.exec("SELECT applied FROM _migrations")[0].applied as number;

// ---------------------------------------------------------------- 2. this build opens it, and changes it
NEW.migrate(sql, NEW.STEPS);
NEW.completeFolded(sql);
const s1 = read();
const applied1 = sql.exec("SELECT applied FROM _migrations")[0].applied as number;
console.log(`the build before (${ref}) counts ${applied0} steps; this build counts ${applied1}\n`);

run(NEW, A, "thread.place", { sid: sid(32), parent: sid(10) });
run(NEW, A, "thread.done", { sid: sid(12) });
run(NEW, agent(sid(11)), "thread.attention", { sid: sid(11), what: "Ship it today?" });
thread(NEW, 60, { parent: 10 });
thread(NEW, 61);
const s2 = read();

// ---------------------------------------------------------------- 3. the build before opens it again
let started = true;
try {
  OLD.migrate(sql, OLD.STEPS);
  OLD.completeFolded(sql);
} catch (error) {
  started = false;
  say(false, "the build before starts on the migrated store", [(error as Error).message]);
}
if (started) {
  const applied = sql.exec("SELECT applied FROM _migrations")[0].applied as number;
  say(true, `the build before starts on the migrated store: its migrate runs no step and leaves the count at ${applied} (it knows ${OLD.STEPS.length})`);
  const s3 = read();
  say(changed(s2, s3).length === 0, "starting the build before changes no row", changed(s2, s3));

  // place and track: what the build before files threads by.
  const kept = (name: string) => {
    const a = s0.tables.get(name)!;
    const b = s3.tables.get(name)!;
    return [...a].filter(([id, row]) => JSON.stringify(row) !== JSON.stringify(b.get(id))).map(([id]) => id);
  };
  say(kept("place").length === 0, `place rows are as the build before wrote them (${s0.tables.get("place")!.size})`, kept("place"));
  say(kept("track").length === 0, `track rows are as the build before wrote them (${s0.tables.get("track")!.size})`, kept("track"));

  let feed3: ReturnType<typeof oldFeed> | null = null;
  try {
    feed3 = oldFeed();
    say(true, `the build before reads its feed: a whole snapshot, ${feed3.length} rows`);
  } catch (error) {
    say(false, "the build before reads its feed", [(error as Error).message]);
  }
  if (feed3) {
    for (const kind of ["place", "track"]) {
      const a = new Map(feed0.filter((r) => r.kind === kind).map((r) => [r.id, strip(r)]));
      const b = new Map(feed3.filter((r) => r.kind === kind).map((r) => [r.id, strip(r)]));
      const differs = [...a].filter(([id, row]) => b.get(id) !== row).map(([id]) => id).concat([...b.keys()].filter((id) => !a.has(id)).map((id) => `new: ${id}`));
      say(differs.length === 0, `the feed's ${kind} rows are those of before the step (${a.size}), but for their version`, differs);
    }
    const sessions0 = new Set(feed0.filter((r) => r.kind === "session").map((r) => r.id));
    const sessions3 = new Set(feed3.filter((r) => r.kind === "session").map((r) => r.id));
    say([...sessions0].every((id) => sessions3.has(id)), `every session the feed had before the step is in it (${sessions0.size})`, [...sessions0].filter((id) => !sessions3.has(id)));
  }

  // Read before the build before changes anything.
  const doneHere = sql.exec("SELECT id FROM session WHERE done_at IS NOT NULL AND id IN (SELECT session_id FROM place WHERE done_at IS NULL) ORDER BY id").map((r) => r.id);
  const roles = sql.exec("SELECT id FROM session WHERE role IS NULL AND id IN (SELECT agent_session FROM track) ORDER BY id").map((r) => r.id);
  const standAsAgent = tryRun(OLD, agent(sid(1)), "track.set_stand", { tid: tid(1), stand: "After the revert" });
  const roleNote = [`not by role, a track's agent setting its stand: ${standAsAgent.ok ? "accepted" : JSON.stringify(standAsAgent)}`];

  // The build before changes what it had, and what this build made.
  const done10 = tryRun(OLD, A, "thread.done", { sid: sid(10) });
  say(done10.ok, "the build before marks Done a thread it had placed", done10.ok ? [] : [JSON.stringify(done10)]);
  const done1 = tryRun(OLD, A, "track.done", { tid: tid(1) });
  say(done1.ok, "the build before marks a track Done", done1.ok ? [] : [JSON.stringify(done1)]);
  let made = true;
  try {
    thread(OLD, 70, { track: 3 });
  } catch (error) {
    made = false;
    say(false, "the build before makes a session with a place", [(error as Error).message]);
  }
  if (made) say(true, "the build before makes a session with a place (the columns this build added to session have defaults)");

  console.log("\nfor the record: what a revert does not bring back");
  say(null, `the step changed these rows of the build before in place (columns it had; version, floor and things apart)`, changed(s0, s1, ["version"]));
  const metaChanged = Object.keys(s0.meta).filter((c) => JSON.stringify(s0.meta[c]) !== JSON.stringify(s1.meta[c]));
  say(null, `meta: ${metaChanged.map((c) => `${c} ${s0.meta[c]} -> ${s1.meta[c]}`).join(", ")} (every client of the build before is reset, and takes a snapshot)`);
  say(null, "what this build wrote after the step, by table (place and track never)", changed(s1, s2, ["version"]));
  const noPlace = sql.exec("SELECT id, role, machine FROM session WHERE id NOT IN (SELECT session_id FROM place) ORDER BY id");
  say(null, `sessions with no place row, which the build before lists under no track and in no thread list (${noPlace.length})`, noPlace.map((r) => `${r.id} role=${r.role} machine=${JSON.stringify(r.machine)}`));
  const onNoPlace = tryRun(OLD, A, "thread.done", { sid: sid(60) });
  say(null, `the build before, asked to mark Done a thread this build made (no place): ${onNoPlace.ok ? "accepted" : JSON.stringify(onNoPlace)}`);
  const need = sql.exec("SELECT id, session_id, state FROM need ORDER BY id");
  const marks = sql.exec("SELECT session_id FROM place WHERE attention IS NOT NULL ORDER BY session_id").map((r) => r.session_id);
  say(null, `needs the build before does not read (${need.length}); its own attention marks are still on place (${marks.length})`, [...need.map((r) => `need ${r.id} on ${r.session_id}: ${r.state}`), ...marks.map((id) => `place.attention on ${id}`)]);
  say(null, `sessions that were a track's agent and have no role now: the build before reads its role to keep them out of the session list, to start them as a track's agent, and to let their track's threads tell them (${roles.length})`, [...roles, ...roleNote]);
  say(null, `threads this build marked Done that the build before shows open (${doneHere.length})`, doneHere);
  const owed = sql.exec("SELECT grp, call FROM _owed WHERE call = 'usage.created'");
  say(null, `usage rows owed, regrouped by this build; the build before sends them from any group (${owed.length})`, owed.map((r) => `${r.grp}`));

  // ---------------------------------------------------------------- 4. this build opens it once more
  const s4 = read();
  NEW.migrate(sql, NEW.STEPS);
  NEW.completeFolded(sql);
  const s5 = read();
  console.log("\nfor the record: this build deployed again after the revert");
  say(null, `the copy does not run again (meta.things is ${s5.meta.things}); starting changes`, changed(s4, s5).length ? changed(s4, s5) : ["nothing"]);
  const stale = sql.exec(
    `SELECT place.session_id AS id FROM place JOIN session ON session.id = place.session_id
       WHERE (place.done_at IS NULL) <> (session.done_at IS NULL) ORDER BY 1`,
  ).map((r) => r.id);
  say(null, `threads whose Done differs between place (the build before) and session (this build) (${stale.length})`, stale);
  const unparented = sql.exec("SELECT session_id AS id FROM place JOIN session ON session.id = place.session_id WHERE place.track_id IS NOT NULL AND session.parent_session IS NULL AND session.was_track IS NULL ORDER BY 1").map((r) => r.id);
  say(null, `threads the build before put in a track during the revert, which this build shows at the top level (${unparented.length})`, unparented);
}

if (out) db.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`);
db.close();
rmSync(dir, { recursive: true, force: true });
console.log(failed === 0 ? "\nevery check passed" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
