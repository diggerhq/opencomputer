import assert from "node:assert/strict";
import test from "node:test";

import { SERVICE_CONNECTIONS } from "./commands.js";

test("managed service connections exclude the dedicated GitHub App flow", () => {
  assert.equal(SERVICE_CONNECTIONS.includes("linear"), true);
  assert.equal(
    (SERVICE_CONNECTIONS as readonly string[]).includes("github"),
    false,
  );
});
