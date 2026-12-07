import assert from "node:assert/strict";
import test from "node:test";

import { OpenComputerClient } from "./api.js";
import { formatOrgModelKeys, orgKeyProvider } from "./computer-model-key.js";
import { CLIError } from "./errors.js";

test("computer model-key names its provider: anthropic or openai, nothing else", () => {
  assert.equal(orgKeyProvider("anthropic"), "anthropic");
  assert.equal(orgKeyProvider("openai"), "openai");
  for (const value of [undefined, "codex", "openrouter", ""]) {
    assert.throws(
      () => orgKeyProvider(value),
      (error: unknown) => error instanceof CLIError,
    );
  }
});

test("computer model-key show prints each key's last four, or that it is not set", () => {
  assert.equal(
    formatOrgModelKeys({
      anthropic: { set: false },
      openai: { set: true, last4: "4H2K", setAt: "2026-12-06T10:00:00.000Z" },
    }),
    "Anthropic (Claude Code threads): not set\n" +
      "OpenAI (Codex threads): set, ending …4H2K (since 2026-12-06T10:00:00.000Z)\n",
  );
});

test("computer model-key reads both keys and writes one provider's, with the API key", async (context) => {
  const requests: Array<{
    method: string;
    path: string;
    body: string;
    apiKey: string | null;
  }> = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push({
        method: request.method,
        path: new URL(request.url).pathname,
        body: await request.text(),
        apiKey:
          request.headers.get("x-api-key") ??
          request.headers.get("authorization"),
      });
      if (request.method === "GET")
        return Response.json({
          keys: { anthropic: { set: false }, openai: { set: false } },
        });
      if (request.method === "DELETE")
        return new Response(null, { status: 204 });
      return Response.json({
        key: { set: true, last4: "4H2K", setAt: "2026-12-06T10:00:00.000Z" },
      });
    },
  );
  const client = new OpenComputerClient(
    { apiUrl: "https://app.opencomputer.dev", apiKey: "test" },
    "setup",
  );

  assert.deepEqual(await client.computerModelKeys(), {
    anthropic: { set: false },
    openai: { set: false },
  });
  assert.deepEqual(
    await client.setComputerModelKey(
      "openai",
      "sk-proj-abcdefghijklmnopqrstuvwxyz4H2K",
    ),
    {
      set: true,
      last4: "4H2K",
      setAt: "2026-12-06T10:00:00.000Z",
    },
  );
  await client.removeComputerModelKey("anthropic");

  assert.deepEqual(
    requests.map(({ method, path }) => [method, path]),
    [
      ["GET", "/api/managed-agents/computer/model-key"],
      ["PUT", "/api/managed-agents/computer/model-key/openai"],
      ["DELETE", "/api/managed-agents/computer/model-key/anthropic"],
    ],
  );
  assert.deepEqual(JSON.parse(requests[1]!.body), {
    key: "sk-proj-abcdefghijklmnopqrstuvwxyz4H2K",
  });
  assert.ok(requests.every((request) => request.apiKey));
});
