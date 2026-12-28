// The published schema of the Computer API, opc/schema/computer-api.v1.json: every route with its scope (the route
// table and the mutations'), the sessions' shapes as computer/ emits them (computer/schema/session-api.v1.json) and
// the `/work` shapes from their types (work-operations.ts). With --check (`npm run check`, in CI) it writes nothing and
// fails when the committed file differs.
//
// It refuses to emit a `/work` route without a shape, a shape or a session method without a route, and a route whose
// path names a parameter its shape does not have.
//
//   npm run gen:api-schema            write it
//   npm run gen:api-schema -- --check compare only

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { createGenerator } from "ts-json-schema-generator";

import { MUTATION_TABLE } from "../src/actors/org/mutations/table.js";
import { API_ROUTES, ARGS, scopeOf } from "../src/http/api/route-table.js";

type Json = Record<string, any>;
const ROOT = path.resolve(import.meta.dirname, "..");
const SESSIONS = path.join(ROOT, "../../computer/schema/session-api.v1.json");
const PUBLISHED = path.join(ROOT, "../../opc/schema/computer-api.v1.json");

/** The published names of the ops the table calls by a word (request records carry those words). */
const NAMES: Record<string, string> = { list: "sessions.list", create: "sessions.create", get: "sessions.get", patch: "sessions.update" };

const routes = [
  ...API_ROUTES.map((r) => ({ name: NAMES[r.op] ?? r.op, method: r.method, path: r.path, scope: scopeOf(r.op) })),
  ...MUTATION_TABLE.map((m) => ({ name: m.name as string, method: m.method, path: m.path, scope: scopeOf("mutate") })),
];

/** The `/work` types as JSON Schema: each operation's `{ params, result }`, and the definitions they use as `Work.*`. */
function workShapes(): { methods: Json; defs: Json } {
  // The types are checked by `tsc`, not here.
  const generator = createGenerator({ path: path.join(ROOT, "src/http/api/work-operations.ts"), tsconfig: path.join(ROOT, "tsconfig.json"), skipTypeCheck: true, additionalProperties: true });
  const roots = ["WorkOperations", "WorkMutations"];
  const defs: Json = {};
  const methods: Json = {};
  const nameOf = (raw: string) => {
    const name = decodeURIComponent(raw);
    // A type the generator cannot name is named by its place in the source, which any edit moves.
    if (/\d{4,}/.test(name)) throw new Error(`a /work type has no name of its own (${name}): give it one`);
    return `Work.${name.replace(/[^A-Za-z0-9_.]+/g, "_").replace(/_$/, "")}`;
  };
  const rename = (value: any): any => {
    if (Array.isArray(value)) return value.map(rename);
    if (!value || typeof value !== "object") return value;
    // The generator gives `@deprecated <what>` as text, where JSON Schema has a boolean. The text may name one member of
    // a union, so it stays words.
    const { deprecated, ...rest } = value;
    const schema = typeof deprecated === "string" ? { ...rest, description: [rest.description, `Deprecated: ${deprecated}`].filter(Boolean).join("\n") } : value;
    return Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, k === "$ref" ? `#/$defs/${nameOf((v as string).slice("#/definitions/".length))}` : rename(v)]));
  };
  for (const root of roots) {
    const { definitions } = generator.createSchema(root) as { definitions: Json };
    for (const [name, def] of Object.entries(definitions)) {
      if (name === root) Object.assign(methods, rename(def.properties));
      else defs[nameOf(name)] = rename(def);
    }
  }
  return { methods, defs };
}

/** The names of a shape's parameters, through its references and unions. */
function fields(schema: Json, defs: Json): Set<string> {
  if (schema.$ref) return fields(defs[schema.$ref.slice("#/$defs/".length)], defs);
  const parts = [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])] as Json[];
  return new Set([...Object.keys(schema.properties ?? {}), ...parts.flatMap((p) => [...fields(p, defs)])]);
}

function publishedSchema(): Json {
  const { "x-socketOnly": socketOnly, ...sessions } = JSON.parse(readFileSync(SESSIONS, "utf8")) as Json;
  const work = workShapes();
  const $defs: Json = { ...sessions.$defs, ...work.defs };
  const methods: Json = { ...sessions.properties.methods.properties, ...work.methods };

  const wrong: string[] = [];
  const routed = new Set(routes.map((r) => r.name));
  for (const name of Object.keys(methods)) {
    if (routed.has(name) === socketOnly.includes(name)) wrong.push(`${name} has ${routed.has(name) ? "a route, and says it is WebSocket only" : "a shape and no route"}`);
  }
  for (const name of Object.keys(work.methods)) if (name in sessions.properties.methods.properties) wrong.push(`${name} is declared twice`);
  for (const r of API_ROUTES) {
    // What is enforced is the op's scope (`scopeOf`), and a route hands its handler one `sub`.
    if (r.scope !== scopeOf(r.op)) wrong.push(`${r.method} ${r.path}: ${r.op} has routes of different scopes`);
    const subs = [...r.path.matchAll(/\{(\w+)\}/g)].filter(([, param]) => param !== "sessionId" && !ARGS.has(param!));
    if (subs.length > 1) wrong.push(`${r.method} ${r.path} has more than one parameter that is neither sessionId nor in ARGS`);
  }
  for (const r of routes) {
    const shape = methods[r.name];
    if (!shape) {
      if (r.path.startsWith("/work/")) wrong.push(`${r.method} ${r.path} (${r.name}) has no shape in work-operations.ts`);
      continue;
    }
    const declared = fields(shape.properties.params, $defs);
    for (const [, param] of r.path.matchAll(/\{(\w+)\}/g)) if (!declared.has(param!)) wrong.push(`${r.method} ${r.path}: ${r.name} has no parameter ${param}`);
  }
  if (wrong.length) throw new Error(`the routes and the shapes disagree:\n  ${wrong.join("\n  ")}`);

  const { $schema, properties, $defs: _, ...rest } = sessions;
  const byName: Json = Object.fromEntries(socketOnly.map((name: string) => [name, "-"]));
  for (const r of routes) if (methods[r.name]) byName[r.name] ??= `${r.method} ${r.path}`;
  return {
    $schema,
    ...rest,
    $id: "https://opencomputer.dev/schemas/computer-api.v1.json",
    title: "OpenComputer Computer API v1",
    description:
      "Routes, objects, events, methods and notifications of the Computer API. x-routes lists every HTTP route and the scope its key needs (null: any key); a route's name is its operation's in properties.methods, when its shape is published. Generated by services/managed-agents/scripts/api-schema.ts; do not edit.",
    "x-routes": routes,
    "x-methods": byName,
    properties: { ...properties, methods: { ...properties.methods, properties: methods, required: Object.keys(methods) } },
    $defs,
  };
}

const text = `${JSON.stringify(publishedSchema(), null, 2)}\n`;
if (!process.argv.includes("--check")) {
  writeFileSync(PUBLISHED, text);
  console.log(`wrote opc/schema/computer-api.v1.json (${routes.length} routes, ${text.length} bytes)`);
} else if (readFileSync(PUBLISHED, "utf8") !== text) {
  console.error("FAIL opc/schema/computer-api.v1.json differs from what the routes and shapes emit: run `npm run gen:api-schema` in services/managed-agents and commit it");
  process.exit(1);
} else console.log(`api schema ok: ${routes.length} routes`);
