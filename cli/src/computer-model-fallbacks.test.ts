import assert from "node:assert/strict";
import { test } from "node:test";

import { OpenComputerClient } from "./api.js";
import { formatOrgFallbacks, movedOrder, orgFallbackKind } from "./computer-model-fallbacks.js";

test("computer model-fallbacks takes api_key or subscription, nothing else", () => {
  assert.equal(orgFallbackKind(undefined), "api_key");
  assert.equal(orgFallbackKind("sub"), "subscription");
  assert.throws(() => orgFallbackKind("chatgpt"), /Unknown kind/);
});

test("computer model-fallbacks move places one at a position, clamped", () => {
  assert.deepEqual(movedOrder(["a", "b", "c"], "c", 1), ["c", "a", "b"]);
  assert.deepEqual(movedOrder(["a", "b", "c"], "a", 9), ["b", "c", "a"]);
  assert.throws(() => movedOrder(["a"], "z", 1), /No fallback/);
});

test("computer model-fallbacks list prints the order, health and last four only", () => {
  assert.equal(
    formatOrgFallbacks({
      anthropic: [
        { id: "fb_1", kind: "api_key", label: "Main", last4: "AAAA", setAt: "x", health: "limited", limitedUntil: "2026-12-09T12:00:00Z" },
        { id: "fb_2", kind: "subscription", label: "Team Max", last4: "BBBB", setAt: "x", health: "serving" },
      ],
      openai: [],
    }),
    "Claude Code (anthropic):\n  1. Main (API key …AAAA) rate-limited until 2026-12-09T12:00:00Z  fb_1\n  2. Team Max (subscription …BBBB) serving now  fb_2\nCodex (openai):\n  none\n",
  );
});

test("computer model-fallbacks calls the fallback routes with the API key", async (context) => {
  const requests: Array<[string, string, string]> = [];
  const fallback = { id: "fb_0123456789abcdef", kind: "api_key", label: "Main", last4: "AAAA", setAt: "x", health: "serving" };
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push([request.method, new URL(request.url).pathname, await request.text()]);
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    if (request.method === "GET") return Response.json({ fallbacks: { anthropic: [fallback], openai: [] }, canManage: true });
    if (request.method === "PUT") return Response.json({ fallbacks: [fallback] });
    return Response.json({ fallback });
  });
  const client = new OpenComputerClient({ apiUrl: "https://app.opencomputer.dev", apiKey: "test" }, "setup");
  assert.deepEqual((await client.computerModelFallbacks()).anthropic, [fallback]);
  await client.addComputerModelFallback("anthropic", { kind: "subscription", key: "sk-ant-oat01-x" });
  await client.reorderComputerModelFallbacks("openai", ["fb_0123456789abcdef"]);
  await client.renameComputerModelFallback("fb_0123456789abcdef", "Backup");
  await client.removeComputerModelFallback("fb_0123456789abcdef");
  assert.deepEqual(
    requests.map(([method, path]) => [method, path]),
    [
      ["GET", "/api/managed-agents/computer/model-fallbacks"],
      ["POST", "/api/managed-agents/computer/model-fallbacks/anthropic"],
      ["PUT", "/api/managed-agents/computer/model-fallbacks/openai/order"],
      ["PATCH", "/api/managed-agents/computer/model-fallbacks/fb_0123456789abcdef"],
      ["DELETE", "/api/managed-agents/computer/model-fallbacks/fb_0123456789abcdef"],
    ],
  );
  assert.deepEqual(JSON.parse(requests[1]![2]), { kind: "subscription", key: "sk-ant-oat01-x" });
});
