import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// CI runs, and the deploy follows, only when a listed path changes. A file this service reads from another
// owner and that is not listed can change without any test here running.
const service = fileURLToPath(new URL("..", import.meta.url).href);
const repo = resolve(service, "../..");
const workflow = readFileSync(join(repo, ".github/workflows/managed-agents.yml"), "utf8");
const bare = (path: string) => path.replace(/\/(\*\*)?$/, "");

/** The workflow's four copies of the list: the two triggers and the two tree fingerprints. */
function lists(): string[][] {
  const triggers = [...workflow.matchAll(/^    paths:\n((?:      - .+\n)+)/gm)].map((m) => m[1]!.trim().split("\n").map((line) => bare(line.replace(/^\s*- /, ""))));
  const fingerprints = [...workflow.matchAll(/for path in (.+); do/g)].map((m) => m[1]!.split(" ").map(bare));
  return [...triggers, ...fingerprints];
}

/** Every path outside this service that a file in it names by a relative path, as the repository knows it. */
function read(): string[] {
  const found = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!["node_modules", "dist", ".wrangler", ".blue"].includes(entry.name)) walk(path);
      } else if (/\.(ts|mts|mjs|js)$/.test(entry.name) && path !== fileURLToPath(import.meta.url)) {
        const text = readFileSync(path, "utf8");
        for (const { 1: named, index } of text.matchAll(/["'`]((?:\.\.\/)+[\w@][\w@.\-/]*)/g)) {
          // A name finished by a `${…}` is a folder of files chosen in code: each is listed by itself.
          if (text.startsWith("${", index + 1 + named!.length)) continue;
          const target = resolve(dir, named!);
          const outside = relative(repo, target);
          if (outside.startsWith("..") || !relative(service, target).startsWith("..")) continue;
          const source = outside.replace(/\.js$/, ".ts");
          if (existsSync(join(repo, source))) found.add(source);
          else if (existsSync(target)) found.add(outside);
        }
      }
    }
  };
  for (const dir of ["src", "test", "scripts"]) walk(join(service, dir));
  return [...found].sort();
}

describe("the paths that run this service's CI", () => {
  it("are one list, written four times", () => {
    const [first, ...rest] = lists();
    expect(rest).toHaveLength(3);
    for (const list of rest) expect(list).toEqual(first);
  });

  it("name every file this service reads from outside itself", () => {
    const listed = lists()[0]!;
    expect(read().filter((path) => !listed.some((entry) => path === entry || path.startsWith(`${entry}/`)))).toEqual([]);
  });
});
