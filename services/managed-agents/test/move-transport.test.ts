// The by-id boundary (design 029, condition 5): an object is addressed by id in a fixed list of places, counted by
// expression, and the move's own place hands out the move's calls and nothing else: a port by id, and one door by
// name for a reservation and its cancellation. A new by-id expression anywhere, a wider transport, a second read by
// name, one more use of the transport, or a helper under one of its names fails here; nothing is skipped by file.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MOVE_CALLS, moveDoor, movePort, pickTarget } from "../src/actors/relocate-transport.js";

const SRC = path.join(__dirname, "..", "src");
const TRANSPORT = "actors/relocate-transport.ts";
/** Every expression that turns an id into an object, or makes an id with no name, by file. Exact. */
const BY_ID: Record<string, number> = {
  [TRANSPORT]: 2, // the port's one read, and the target's pick
  "object-moved.ts": 2, // the resolver following a refusal: one read, written twice (with and without placement)
  "deployment-region.ts": 1, // a thread writer by the id Org stored
  "http/api/request-facts.ts": 1, // the same binding, wrapped for the request log
  "actors/addresses.ts": 1, // a new thread writer's id
};
const EXPRESSION = /\.\s*(?:idFromString|newUniqueId)\s*\(/g;
const CALLS = ["relocReserve", "relocPrepare", "relocPull", "relocBatch", "relocCommit", "relocCancel", "relocDecision", "relocRewrite"];

const DOOR_CALLS = ["relocCancel", "relocReserve"];
/** Every place the transport is used, by file: the function and the binding it is handed. Exact, in order. */
const USES: Record<string, string[]> = {
  "actors/session-log/durable-object.ts": ["movePort(this.env.SESSION_LOG"], // a log's copy asks its source
};
const NAMES = "movePort|moveDoor|pickTarget";
/** Each use of one of the transport's names: the call and what it is handed. */
const uses = (sources: Record<string, string>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(sources).flatMap(([file, text]) => { const found = file === TRANSPORT ? [] : [...text.matchAll(new RegExp(`\\b(?:${NAMES})\\s*\\(\\s*[\\w.]*`, "g"))].map((m) => m[0].replace(/\s+/g, "")); return found.length ? [[file, found]] : []; }));
/** A thing of the transport's names that is not the transport's: a helper declared elsewhere, or another module's under that name. */
const lookalikes = (sources: Record<string, string>): string[] =>
  Object.entries(sources).flatMap(([file, text]) => {
    if (file === TRANSPORT) return [];
    const out: string[] = [];
    for (const m of text.matchAll(new RegExp(`\\b(?:function\\*?|const|let|var|class)\\s+(${NAMES})\\b|\\bas\\s+(${NAMES})\\b|[{,(]\\s*(${NAMES})\\s*[:=]`, "g"))) out.push(`${file}: declares ${m[1] ?? m[2] ?? m[3]}`);
    for (const m of text.matchAll(new RegExp(`import\\s+(?:type\\s+)?\\{([^}]*)\\}\\s*from\\s*["']([^"']+)["']`, "g"))) if (new RegExp(`\\b(?:${NAMES})\\b`).test(m[1]!) && !/relocate-transport(?:\.js)?$/.test(m[2]!)) out.push(`${file}: imports a transport name from ${m[2]}`);
    return out;
  });

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.ts$/.test(e.name) && !e.name.endsWith(".d.ts") ? [path.join(dir, e.name)] : []));
const counted = (sources: Record<string, string>): Record<string, number> =>
  Object.fromEntries(Object.entries(sources).flatMap(([file, text]) => { const n = [...text.matchAll(EXPRESSION)].length; return n ? [[file, n]] : []; }));
/** What differs from the list: a file not on it, or a count that is not the listed one. */
const strays = (found: Record<string, number>, listed: Record<string, number>): string[] =>
  [...new Set([...Object.keys(found), ...Object.keys(listed)])].sort().flatMap((file) => (found[file] === listed[file] ? [] : [`${file}: ${found[file] ?? 0} by-id expressions, ${listed[file] ?? 0} listed`]));

/** What is wrong with a transport's text: anything that lets a caller do more than a move's call. */
function faults(text: string): string[] {
  const out: string[] = [];
  const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  for (const m of code.matchAll(/^\s*import\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/gm)) if (!m[1]) out.push(`imports code from ${m[2]}`);
  if (/\bimport\s*\(/.test(code)) out.push("imports at run time");
  const exported = [...code.matchAll(/^export\s+(?:const|function|type|interface|class)\s+(\w+)/gm)].map((m) => m[1]!).sort();
  const allowed = ["MOVE_CALLS", "MoveCall", "MovePort", "moveDoor", "movePort", "pickTarget"];
  for (const name of exported) if (!allowed.includes(name)) out.push(`exports ${name}`);
  if (/^export\s+(?:\*|\{|default)/m.test(code)) out.push("re-exports");
  const list = /MOVE_CALLS\s*=\s*\[([^\]]*)\]/.exec(code)?.[1];
  const calls = list ? [...list.matchAll(/["'](\w+)["']/g)].map((m) => m[1]!) : [];
  if (JSON.stringify([...calls].sort()) !== JSON.stringify([...CALLS].sort())) out.push(`calls are ${calls.join(", ") || "none"}`);
  const reads = [...code.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*[^;]*?\.get\s*\(/g)].map((m) => m[1]!);
  const gets = [...code.matchAll(/\.get\s*\(/g)].length;
  if (gets !== 1 || reads.length !== 1) out.push(`${gets} reads of the binding, ${reads.length} held in a name`);
  for (const name of reads) {
    // The object read by id is used once, for one of the listed calls, and goes nowhere else.
    const uses = [...code.matchAll(new RegExp(`\\b${name}\\b(?!\\s*=[^=])([^\\n;]{0,12})`, "g"))].map((m) => m[1]!);
    for (const after of uses) if (!/^\[method\]\(/.test(after)) out.push(`the object is used as "${name}${after.trim()}"`);
  }
  // The door: the one read by name, inside `moveDoor`, used for a call of the two a move begins and ends with.
  const named = [...code.matchAll(/\.\s*getByName\s*\(/g)].length;
  if (named !== 1) out.push(`${named} reads by name`);
  const door = /export function moveDoor\b[\s\S]*?\n\}/.exec(code)?.[0] ?? "";
  if ([...door.matchAll(/\.\s*getByName\s*\(/g)].length !== named) out.push("a read by name outside the door");
  const doors = [...new Set([...door.matchAll(/["'](\w+)["']/g)].map((m) => m[1]!))].sort();
  if (JSON.stringify(doors) !== JSON.stringify(DOOR_CALLS)) out.push(`the door's calls are ${doors.join(", ") || "none"}`);
  for (const m of door.matchAll(/\.\s*getByName\s*\([^)]*\)([^\n;]{0,80})/g)) if (!/^ as Record<string, \(\.\.\.args: unknown\[\]\) => unknown>\)\[method\]!\(/.test(m[1]!)) out.push(`the named object is used as "${m[1]!.trim()}"`);
  if (/\.fetch\s*\(|\.connect\s*\(/.test(code)) out.push("fetches or connects");
  return out;
}

describe("objects addressed by id", () => {
  const sources = Object.fromEntries(files(SRC).map((abs) => [path.relative(SRC, abs), readFileSync(abs, "utf8")]));

  it("are addressed in the listed places, each the listed number of times", () => {
    expect(strays(counted(sources), BY_ID)).toEqual([]);
  });
  it("a new place, or one more expression in a listed place, is found", () => {
    expect(strays(counted({ ...sources, "actors/org/durable-object.ts": "const log = env.SESSION_LOG.get(env.SESSION_LOG.idFromString(id));" }), BY_ID)).toEqual(["actors/org/durable-object.ts: 1 by-id expressions, 0 listed"]);
    expect(strays(counted({ ...sources, [TRANSPORT]: `${sources[TRANSPORT]}\nexport const other = (ns: any, id: string) => ns.get(ns . idFromString (id));` }), BY_ID)).toEqual([`${TRANSPORT}: 3 by-id expressions, 2 listed`]);
    expect(strays(counted({ ...sources, "http/x.ts": "const id = env.COMPUTERS\n  .newUniqueId();" }), BY_ID)).toEqual(["http/x.ts: 1 by-id expressions, 0 listed"]);
  });
  it("a declaration of the binding's shape is not an expression", () => {
    expect(counted({ "a.ts": "interface ById { idFromString(id: string): DurableObjectId; newUniqueId(): DurableObjectId }" })).toEqual({});
  });
});

describe("the move's transport", () => {
  const text = readFileSync(path.join(SRC, TRANSPORT), "utf8");

  it("hands out the move's calls and nothing else", () => {
    expect(faults(text)).toEqual([]);
    expect([...MOVE_CALLS].sort()).toEqual([...CALLS].sort());
  });
  it("a wider transport is found", () => {
    expect(faults(text.replace('"relocRewrite"]', '"relocRewrite", "append"]'))).toEqual([expect.stringContaining("append")]);
    expect(faults(`${text}\nexport const objectOf = (namespace: ById, id: string) => namespace.get(namespace.idFromString(id));`)).toEqual(expect.arrayContaining(["exports objectOf", "2 reads of the binding, 2 held in a name"]));
    expect(faults(text.replace("return object[method](...args);", "return object;"))).toEqual(['the object is used as "object"']);
    expect(faults(text.replace("return object[method](...args);", "return object.append(...args);"))).toEqual([expect.stringContaining("object.append")]);
    expect(faults(text.replace("return object[method](...args);", "void object.fetch(args[0]); return object[method](...args);"))).toEqual([expect.stringContaining("object.fetch"), "fetches or connects"]);
    expect(faults(text.replace('import type { Movable } from "./relocate.js";', 'import { owed } from "../durable/outbox.js";\nimport type { Movable } from "./relocate.js";'))).toEqual(["imports code from ../durable/outbox.js"]);
    expect(faults(`${text}\nexport * from "./relocate.js";`)).toEqual(["re-exports"]);
  });
  it("a second read by name, or a wider door, is found", () => {
    expect(faults(`${text}\nconst other = (namespace: { getByName(name: string): unknown }, name: string) => namespace.getByName(name);`)).toEqual(["2 reads by name", "a read by name outside the door"]);
    expect(faults(text.replace('(method: "relocReserve" | "relocCancel") =>', '(method: "relocReserve" | "relocCancel" | "relocCommit") =>'))).toEqual(["the door's calls are relocCancel, relocCommit, relocReserve"]);
    expect(faults(text.replace("(namespace.getByName(name) as Record<string, (...args: unknown[]) => unknown>)[method]!(...args);", "namespace.getByName(name);"))).toEqual(['the named object is used as ""']);
    expect(faults(text.replace("(namespace.getByName(name) as Record<string, (...args: unknown[]) => unknown>)[method]!(...args);", "(namespace.getByName(name) as { append(...args: unknown[]): unknown }).append(...args);"))).toEqual([expect.stringContaining("append")]);
  });
  it("a door makes the two calls on the object of that name, and holds no other", async () => {
    const relocReserve = vi.fn(async () => ({ ok: true }));
    const relocCancel = vi.fn(async () => ({ ok: true }));
    const getByName = vi.fn(() => ({ relocReserve, relocCancel, relocCommit: () => "not the door's", append: () => "application" }));
    const door = moveDoor({ getByName }, "cs_1");
    expect(Object.keys(door).sort()).toEqual(DOOR_CALLS);
    expect(Object.isFrozen(door)).toBe(true);
    for (const other of [...CALLS.filter((call) => !DOOR_CALLS.includes(call)), "append", "fetch"]) expect((door as unknown as Record<string, unknown>)[other]).toBeUndefined();
    expect(getByName).not.toHaveBeenCalled();
    await door.relocReserve({ attempt: "a", target: "t", city: null } as never);
    await door.relocCancel("a", "why", "t");
    expect(getByName.mock.calls).toEqual([["cs_1"], ["cs_1"]]);
    expect([relocReserve.mock.calls.length, relocCancel.mock.calls.length]).toEqual([1, 1]);
  });
  it("a port makes the listed calls on the object of that id, and holds no other", async () => {
    const relocDecision = vi.fn(async (attempt: string) => ({ decision: null, reserved: attempt === "a" }));
    const get = vi.fn(() => ({ relocDecision, append: () => "application" }));
    const namespace = { idFromString: (id: string) => ({ id }) as unknown as DurableObjectId, newUniqueId: () => ({ toString: () => "picked" }) as unknown as DurableObjectId, get };
    const port = movePort(namespace, "abc", "enam");
    expect(Object.keys(port).sort()).toEqual([...CALLS].sort());
    expect(Object.isFrozen(port)).toBe(true);
    expect((port as unknown as Record<string, unknown>).append).toBeUndefined();
    expect((port as unknown as Record<string, unknown>).fetch).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(await port.relocDecision("a")).toEqual({ decision: null, reserved: true });
    expect(get).toHaveBeenCalledWith({ id: "abc" }, { locationHint: "enam" });
    await movePort(namespace, "abc").relocDecision("b");
    expect(get).toHaveBeenLastCalledWith({ id: "abc" }, undefined);
    expect(pickTarget(namespace)).toBe("picked");
  });
});

// Who may hold the transport at all: the one movable object, the session log. Anything else that imports it (a route, another actor,
// the resolver) could make a move's call on an object it has no business moving.
const IMPORTERS = ["actors/session-log/durable-object.ts"];
const importers = (sources: Record<string, string>): string[] =>
  Object.entries(sources).flatMap(([file, text]) => (/(?:from\s+|import\s*\(\s*)["'][^"']*relocate-transport(?:\.js)?["']/.test(text) ? [file] : [])).sort();

describe("the transport's importers", () => {
  const sources = Object.fromEntries(files(SRC).map((abs) => [path.relative(SRC, abs), readFileSync(abs, "utf8")]));
  it("are the one movable object and nobody else", () => {
    expect(importers(sources)).toEqual(IMPORTERS);
  });
  it("use it in the listed places, each handed the listed binding, and nothing else goes by its names", () => {
    expect(uses(sources)).toEqual(USES);
    expect(lookalikes(sources)).toEqual([]);
  });
  it("one more use in a listed place, a use anywhere else, or a helper of the same name, is found", () => {
    const log = "actors/session-log/durable-object.ts";
    expect(uses({ ...sources, [log]: `${sources[log]}\nconst door = moveDoor(this.env.SESSION_LOG, name);` })[log]).toEqual([...USES[log]!, "moveDoor(this.env.SESSION_LOG"]);
    expect(uses({ ...sources, "actors/org/durable-object.ts": "const log = movePort(\n  this.env.SESSION_LOG, id);" })["actors/org/durable-object.ts"]).toEqual(["movePort(this.env.SESSION_LOG"]);
    expect(lookalikes({ ...sources, "http/x.ts": "const movePort = (ns: any, id: string) => ns.get(id);" })).toEqual(["http/x.ts: declares movePort"]);
    expect(lookalikes({ ...sources, "http/x.ts": "function moveDoor(ns: any, name: string) { return ns.getByName(name); }" })).toEqual(["http/x.ts: declares moveDoor"]);
    expect(lookalikes({ ...sources, "http/x.ts": 'import { stubOf as pickTarget } from "./y.js";' })).toEqual(["http/x.ts: declares pickTarget", "http/x.ts: imports a transport name from ./y.js"]);
    expect(lookalikes({ ...sources, "http/x.ts": 'import { movePort } from "./y.js";' })).toEqual(["http/x.ts: imports a transport name from ./y.js"]);
  });
  it("an ordinary caller importing it is found, statically or at run time", () => {
    expect(importers({ ...sources, "http/api/session-routes.ts": 'import { movePort } from "../../actors/relocate-transport.js";' })).toContain("http/api/session-routes.ts");
    expect(importers({ ...sources, "actors/org/durable-object.ts": 'const t = await import("../relocate-transport.js");' })).toContain("actors/org/durable-object.ts");
  });
});
