import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MUTATION_ROUTES, MUTATION_TABLE, matchMutation, mutationRequest, type MutationName } from "./mutation-table.js";

describe("the mutation table", () => {
  it("is the server's, copied (npm run mutations)", () => {
    const server = path.resolve(import.meta.dirname, "../../../../services/managed-agents/src/actors/org/mutations/table.ts");
    expect(readFileSync(path.resolve(import.meta.dirname, "mutation-table.ts"), "utf8")).toBe(readFileSync(server, "utf8"));
  });

  it("puts path arguments in the path and the rest in the body, and reads them back", () => {
    const r = mutationRequest("thread.place", { sid: "cs_0123456789abcdef", trackId: null });
    expect(r).toEqual({ method: "PUT", path: "/work/threads/cs_0123456789abcdef/track", body: { trackId: null } });
    expect(matchMutation(r.method, r.path)).toEqual({ name: "thread.place", args: { sid: "cs_0123456789abcdef" } });
    expect(matchMutation("GET", r.path)).toBeNull();
  });

  it("sends a changed mutation by the route its arguments name", () => {
    const doc = { baseRev: 1, text: "a" };
    expect(mutationRequest("doc.save", { tid: "trk_0123456789abcdef", ...doc })).toEqual({ method: "PUT", path: "/work/tracks/trk_0123456789abcdef/doc", body: doc });
    const r = mutationRequest("doc.save", { sid: "cs_0123456789abcdef", ...doc });
    expect(r).toEqual({ method: "PUT", path: "/work/threads/cs_0123456789abcdef/doc", body: doc });
    expect(matchMutation(r.method, r.path)).toEqual({ name: "doc.save", args: { sid: "cs_0123456789abcdef" } });
    expect(mutationRequest("thread.place", { sid: "cs_0123456789abcdef", parent: null }).body).toEqual({ parent: null });
  });

  it("gives every mutation a route no other has, and reads each back as itself", () => {
    const routes = MUTATION_TABLE.map((r) => `${r.method} ${r.path.replace(/\{\w+\}/g, "{}")}`);
    expect(new Set(routes).size).toBe(routes.length);
    expect(new Set(MUTATION_TABLE.map((r) => r.name))).toEqual(new Set(Object.keys(MUTATION_ROUTES)));
    for (const name of Object.keys(MUTATION_ROUTES) as MutationName[]) {
      const [method, path] = MUTATION_ROUTES[name];
      const args = Object.fromEntries([...path.matchAll(/\{(\w+)\}/g)].map((m) => [m[1]!, "x"]));
      expect(mutationRequest(name, args)).toEqual({ method, path: path.replace(/\{\w+\}/g, "x"), body: {} });
      expect(matchMutation(method, path.replace(/\{\w+\}/g, "x"))).toEqual({ name, args });
    }
  });

  it("has the mutations of needs and of what is said on home", () => {
    expect(mutationRequest("need.answer", { needId: "nd_0123456789abcdef", option: 1 })).toEqual({ method: "POST", path: "/work/needs/nd_0123456789abcdef/answer", body: { option: 1 } });
    expect(mutationRequest("need.withdraw", { needId: "nd_0123456789abcdef" }).path).toBe("/work/needs/nd_0123456789abcdef/withdraw");
    expect(mutationRequest("say", { text: "hello" })).toEqual({ method: "POST", path: "/work/say", body: { text: "hello" } });
  });
});
