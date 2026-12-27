import assert from "node:assert/strict";
import test from "node:test";

import { APIError, OpenComputerClient } from "./api.js";

test("reconnect asks the backend to preserve and reauthorize the logical connection", async (context) => {
  let request: Request | undefined;
  context.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      request = new Request(input, init);
      return Response.json({
        service: "linear",
        label: "engineering",
        status: "pending",
        connectionId: "conn_1",
        authorizationUrl: "https://connect.example/linear",
      });
    },
  );
  const client = new OpenComputerClient({
    apiUrl: "https://app.opencomputer.dev",
    apiKey: "test",
  });

  await client.linkServiceConnection({
    service: "linear",
    label: "engineering",
    reconnect: true,
  });

  assert.equal(
    new URL(request!.url).pathname,
    "/api/managed-agents/connections/linear/link",
  );
  assert.deepEqual(await request!.json(), {
    service: "linear",
    label: "engineering",
    reconnect: true,
  });
});

// Review reproduction (U6): the header names the operation the caller's key
// stands for, not the request it was sent with. The body is the backend's
// to compare; hashing it here turned a retry with different inputs into a
// second resource instead of the conflict the key promises.
test("mutations derive idempotency headers from the caller's key and the target only", async (context) => {
  const requests: Request[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json({ key: { last4: "abcd" }, keys: {} });
    },
  );
  const client = new OpenComputerClient(
    { apiUrl: "https://app.opencomputer.dev", apiKey: "test" },
    "retry-42",
  );

  await client.setComputerModelKey("anthropic", "sk-one");
  await client.setComputerModelKey("anthropic", "sk-one");
  await client.setComputerModelKey("anthropic", "sk-two");
  await client.setComputerModelKey("openai", "sk-one");
  await client.computerModelKeys();

  const keys = requests.map((request) =>
    request.headers.get("idempotency-key"),
  );
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  assert.equal(keys[0], keys[2], "a different body is the same operation");
  assert.notEqual(
    keys[0],
    keys[3],
    "a different target is a different operation",
  );
  assert.equal(keys[4], null, "reads carry no key");
  assert.equal(keys[0]?.includes("retry-42"), false);
});

test("a 402 carries the halt reason and prefers the action link", async (context) => {
  context.mock.method(globalThis, "fetch", async () =>
    Response.json(
      {
        error: {
          code: "insufficient_credits",
          message: "Your 3-day trial has ended.",
          haltReason: "trial_days",
          actionUrl: "https://app.opencomputer.dev/billing",
          upgradeUrl: "https://app.opencomputer.dev/billing?plan=max",
        },
      },
      { status: 402 },
    ),
  );
  const client = new OpenComputerClient({
    apiUrl: "https://app.opencomputer.dev",
    apiKey: "test",
  });
  await assert.rejects(client.credits(), (error: unknown) =>
    error instanceof APIError &&
    error.status === 402 &&
    error.haltReason === "trial_days" &&
    error.actionUrl === "https://app.opencomputer.dev/billing",
  );
});

test("credits signals display only when the caller shows the warning", async (context) => {
  const urls: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return Response.json({ usagePlan: "base" });
  });
  const client = new OpenComputerClient({ apiUrl: "https://app.opencomputer.dev", apiKey: "test" });
  await client.credits();
  await client.credits(true);
  assert.deepEqual(urls, [
    "https://app.opencomputer.dev/api/billing/credits",
    "https://app.opencomputer.dev/api/billing/credits?display=1",
  ]);
});

test("connection fetch posts to the provider's fetch route", async (context) => {
  const requests: Request[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return Response.json({ status: 200, body: "{}" });
    },
  );
  const client = new OpenComputerClient({ apiUrl: "https://app.opencomputer.dev", apiKey: "test" }, "setup");
  await client.connectionFetch({ service: "linear", path: "/graphql", method: "POST", body: "{}" });
  await client.connectionFetch({ service: "gmail", path: "/gmail/v1/users/me/profile" });
  assert.deepEqual(
    requests.map((r) => new URL(r.url).pathname),
    ["/api/managed-agents/connections/linear/fetch", "/api/managed-agents/connections/google/fetch"],
  );
  assert.deepEqual(await requests[0]!.json(), { service: "linear", path: "/graphql", method: "POST", body: "{}" });
});
