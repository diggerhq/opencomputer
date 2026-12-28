// The review summary's JSON Schema (src/computer/review.ts → schema/review.v1.json), which Org's
// `review.save` imports (services/managed-agents), and the copy in computer/, whose release holds
// computer/ only (computer/deploy/bundle.sh), for the runner's `review_summary` tool. With --check it
// fails when one differs from what the source emits; review.test.ts holds both to it too.
//
//   npm run schema            write both
//   npm run schema -- --check compare only

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { reviewJsonSchema } from "../src/computer/review.js";

const SDK = path.resolve(import.meta.dirname, "..");
const REVIEW_SCHEMA_FILES = ["schema/review.v1.json", "../../computer/schema/review.v1.json"].map((f) => path.join(SDK, f));
const text = `${JSON.stringify(reviewJsonSchema(), null, 2)}\n`;

let stale = 0;
for (const file of REVIEW_SCHEMA_FILES) {
  if (!process.argv.includes("--check")) writeFileSync(file, text);
  else if ((() => { try { return readFileSync(file, "utf8"); } catch { return ""; } })() !== text) {
    console.error(`${path.relative(process.cwd(), file)} is stale: run npm run schema in sdks/typescript`);
    stale++;
  }
}
process.exit(stale ? 1 : 0);
