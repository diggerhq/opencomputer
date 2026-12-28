import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const cli = JSON.parse(await readFile("cli/package.json", "utf8"));

assert.equal(
  cli.bin?.cli,
  cli.bin?.opencomputer,
  "@opencomputer/cli must expose a package-name bin so `npx @opencomputer/cli` is unambiguous",
);

process.stdout.write(`Package contract OK: ${cli.version}\n`);
