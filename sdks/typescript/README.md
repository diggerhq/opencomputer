# @opencomputer/sdk

The official TypeScript client for [OpenComputer](https://github.com/diggerhq/opencomputer)'s Computer. Its one entry point is `@opencomputer/sdk/computer`, the client of Computer's tracks and threads ([below](#computer-tracks-and-threads)).

> **`@opencomputer/sdk/agents` is removed** with the Serverless Agents client side. Code that still needs it pins an earlier version (`@opencomputer/sdk@3.9.0` or before).

> **3.0.0 removed the sandbox client.** `Sandbox`, `Browser`, `SandboxAgent`, `Templates`, `Image`, `Snapshots`, sandbox `Webhooks`, `verifyWebhook`, `SecretStore`, `Usage`/`Tags` and everything else that was exported from the package root (`@opencomputer/sdk`) and `@opencomputer/sdk/node` are gone, because the OpenComputer sandbox platform is shut down. Importing the package root now fails to resolve. Code that still needs the sandbox client pins `@opencomputer/sdk@2`. Versions before 2.0.0 also carried a client for the retired Durable Agent Sessions API. See the [CHANGELOG](./CHANGELOG.md).

## Install

```bash
npm install @opencomputer/sdk
```

## Computer: tracks and threads

`@opencomputer/sdk/computer` is the client of Computer's tracks and threads, added in 3.1.3. `createClient` takes the caller's principal (`org`, `subject`), a `fetch` for paths under the API's root (the caller adds the prefix and the credential), a `connect` that opens the `/live` socket, and a `storage`; `memoryStorage()` keeps everything in memory. The client streams the feed and a session's events, applies writes at once and queues them in storage until the server takes them; a refused write comes back on `failures`.

```ts
import { createClient, memoryStorage } from "@opencomputer/sdk/computer";

const client = createClient({ principal, fetch: apiFetch, connect: openLive, storage: memoryStorage() });
await client.ready;
const { id } = client.createSession({ input: "Fix the failing test" });
client.send(id, "Then open a pull request");
```

It also exports the row, body and frame types, the mutation names and arguments, and the review summary schema (zod). It depends on `zod`.

## Releasing

**Bump the `version` in `package.json` (and `package-lock.json`) in any PR that changes the SDK.** Publishing only fires on a version change — a change merged without a bump silently won't release. One bump per PR is enough.

## License

MIT
