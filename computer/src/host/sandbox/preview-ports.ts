// Virtual preview ports (work 103, C9): the gateway and the previews Worker
// key a preview by its port, and two sessions in containers can both serve
// 5173. So the host gives each previewed `(sandbox id, port)` a number of its
// own in 30000–39999, tells the gateway that number, and the proxy maps it
// back to the session and its port (previews.ts).
//
// Invariants:
// - One number per `(id, port)`, and one entry per number.
// - One entry per name: giving an entry a name frees the entry that had it
//   (the gateway points a name at one number). Whether a sandbox may ask for
//   a name is previews.ts's to decide, before the gateway is asked.
// - A new number is the next free one after the last handed out, wrapping
//   round: never the lowest free, so a number just freed is not given to
//   another session while a public name may still point at it. The place in
//   the round is saved with the entries, so a host restart keeps it.
// - One sandbox holds at most PREVIEWS_PER_SANDBOX numbers, so no session can
//   use the range up for the others: one preview more fails, and says so.
// - The table is in memory and in `$SP_DATA/state/previews.json` (0600,
//   written whole to a temporary file and renamed). A file that does not
//   parse is logged and read as empty: the names it held answer "port not
//   previewed" until their sessions call `preview` again.
// - `owed` are the names of removed sandboxes the gateway has not been heard
//   to take away yet (previews.ts `forget`), each with the thread it was
//   for and the number it was registered with: kept in the same file, so
//   neither a gateway that is away nor a host restart leaves a public name
//   behind. A name given to an entry again is not owed any more.
// - The number is what proves an owed name is still that registration
//   (`registration`), also when the sandbox had no record left. An entry from
//   before it was kept has only the thread, or nothing; the release before
//   this one reads `name` and `from` and drops the number.
// - The range holds none of the host's own ports (preview-proxy.ts
//   `HOST_PORTS`); the unit test asserts it.

import path from 'node:path';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { log } from '../../log.js';

export const VIRTUAL_PORTS = { first: 30000, last: 39999 } as const;
/** The most numbers one sandbox holds at a time. */
export const PREVIEWS_PER_SANDBOX = 32;

export interface PreviewEntry {
  /** What the gateway, the Worker and the proxy's `X-Preview-Port` call this preview. */
  virtual: number;
  /** The sandbox (its runner's id). */
  id: string;
  /** The port inside that sandbox. */
  port: number;
  /** The public name, once the gateway gave one. */
  name?: string;
}

export interface PreviewPorts {
  /** The entry of `(id, port)`: its own when it has one (`fresh` false), else a new number. Throws when `id` has as many as it may, or the range is used up. */
  assign(id: string, port: number): { entry: PreviewEntry; fresh: boolean };
  get(virtual: number): PreviewEntry | undefined;
  byName(name: string): PreviewEntry | undefined;
  /** `name` is this entry's from now on; an entry that held it is freed. */
  setName(virtual: number, name: string): void;
  release(virtual: number): void;
  /** Free every entry of a sandbox (Remove); how many there were. */
  releaseAll(id: string): number;
  all(): PreviewEntry[];
  /** The gateway is to be told `name` is gone, for the thread `from` ('' when there was no record). Called before the entry that holds `name` is freed: its number is kept. */
  owe(name: string, from: string): void;
  /** The gateway heard it, or the name is some entry's again. */
  settle(name: string): void;
  owed(): Owed[];
}

/** A removed sandbox's preview name, the thread to say it for (its key or its `cs_` id; '' when there was no record), and the number the name was registered with. */
export interface Owed { name: string; from: string; virtual?: number }

/** What the host knows of whose an owed name was: `preview-cleanup`'s `registered` (protocol 9). */
export type Registration = { port: number } | { sessionId: string } | { runnerKey: string } | null;

/**
 * The best proof there is of an owed name's registration. Its number first: the host gave it to that sandbox alone, while a
 * session may have registered the name again since. `null`: nothing proves it, and the gateway keeps the name.
 * At protocol 8 nothing is sent of this (`unpreview` goes by name); the wire release sends it.
 */
export function registration(x: Owed): Registration {
  if (x.virtual !== undefined) return { port: x.virtual };
  // Entries from before the number was kept. W1b (design 029) removes these: every host has settled its own by then.
  if (!x.from) return null;
  return x.from.startsWith('cs_') ? { sessionId: x.from } : { runnerKey: x.from };
}

const inRange = (n: unknown, r: { first: number; last: number }): n is number => Number.isInteger(n) && (n as number) >= r.first && (n as number) <= r.last;

function read(file: string, range: { first: number; last: number }): { next: number; entries: PreviewEntry[]; owed: Owed[] } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { next: range.first, entries: [], owed: [] }; // no file yet
  }
  try {
    const j = JSON.parse(text) as { next?: unknown; entries?: unknown; owed?: unknown };
    if (!Array.isArray(j.entries)) throw new Error('no entries');
    const entries: PreviewEntry[] = [];
    for (const e of j.entries as Partial<PreviewEntry>[]) {
      if (!inRange(e?.virtual, range) || typeof e.id !== 'string' || !inRange(e.port, { first: 1, last: 65535 })) throw new Error('a bad entry');
      entries.push({ virtual: e.virtual, id: e.id, port: e.port, ...(typeof e.name === 'string' && { name: e.name }) });
    }
    const owed = (Array.isArray(j.owed) ? (j.owed as Partial<Owed>[]) : []).flatMap((x) => (typeof x?.name === 'string' && typeof x.from === 'string' ? [{ name: x.name, from: x.from, ...(inRange(x.virtual, range) && { virtual: x.virtual }) }] : []));
    return { next: inRange(j.next, range) ? j.next : range.first, entries, owed };
  } catch (e) {
    log.warn(`preview ports: ${file} not read (${(e as Error)?.message ?? e}); starting empty`);
    return { next: range.first, entries: [], owed: [] };
  }
}

/** The table kept in `file`, read now. `range`: tests pass a small one. */
export function previewPorts(file: string, range: { first: number; last: number } = VIRTUAL_PORTS): PreviewPorts {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const loaded = read(file, range);
  let next = loaded.next;
  const byVirtual = new Map<number, PreviewEntry>();
  for (const e of loaded.entries) byVirtual.set(e.virtual, e);
  const owed = new Map(loaded.owed.map((x) => [x.name, x]));

  function save() {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ next, entries: [...byVirtual.values()], ...(owed.size > 0 && { owed: [...owed.values()] }) }, null, 1) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  }
  const find = (f: (e: PreviewEntry) => boolean) => [...byVirtual.values()].find(f);

  return {
    assign(id, port) {
      const have = find((e) => e.id === id && e.port === port);
      if (have) return { entry: have, fresh: false };
      let mine = 0;
      for (const e of byVirtual.values()) if (e.id === id) mine++;
      if (mine >= PREVIEWS_PER_SANDBOX) throw new Error(`this session has ${mine} previews, the most it can have; unpreview one first`);
      const size = range.last - range.first + 1;
      for (let i = 0; i < size; i++) {
        const virtual = range.first + ((next - range.first + i) % size);
        if (byVirtual.has(virtual)) continue;
        const entry: PreviewEntry = { virtual, id, port };
        byVirtual.set(virtual, entry);
        next = virtual === range.last ? range.first : virtual + 1;
        save();
        return { entry, fresh: true };
      }
      throw new Error(`every preview port of this computer is in use (${size}); unpreview one first`);
    },
    get: (virtual) => byVirtual.get(virtual),
    byName: (name) => find((e) => e.name === name),
    setName(virtual, name) {
      const e = byVirtual.get(virtual);
      if (!e || e.name === name) return;
      // The gateway points a name at one number: whatever held it before points nowhere now.
      for (const x of [...byVirtual.values()]) if (x.name === name) byVirtual.delete(x.virtual);
      e.name = name;
      owed.delete(name);
      save();
    },
    release(virtual) {
      if (byVirtual.delete(virtual)) save();
    },
    releaseAll(id) {
      const mine = [...byVirtual.values()].filter((e) => e.id === id);
      for (const e of mine) byVirtual.delete(e.virtual);
      if (mine.length) save();
      return mine.length;
    },
    all: () => [...byVirtual.values()],
    owe(name, from) {
      const virtual = find((e) => e.name === name)?.virtual;
      owed.set(name, { name, from, ...(virtual !== undefined && { virtual }) });
      save();
    },
    settle(name) {
      if (owed.delete(name)) save();
    },
    owed: () => [...owed.values()],
  };
}
