// Throwaway: what a file message's GET costs when the platform passes the bytes on (029 S5). See README.md.
import { DurableObject } from "cloudflare:workers";

// Stands for Slack's file host: public, outside Cloudflare, in us-east-1. Fixed, so this is no open proxy.
const SOURCE = "https://noaa-ghcn-pds.s3.amazonaws.com/ghcnd-stations.txt";
const MAX = 10_000_000;
/** What an unread download may hold in memory; past it, Slack's side waits. */
const HELD = 8 * 1024 * 1024;
const REGIONS = ["enam", "weur", "wnam"];
/** How long a GET that came before its download was started waits for it. */
const START_MS = 10_000;

const source = async (bytes) => {
  const r = await fetch(SOURCE, { headers: { range: `bytes=0-${bytes - 1}` } });
  if (r.status !== 206) throw new Error(`source answered ${r.status}`);
  return r;
};

// `besideHosts`, as in services/managed-agents/src/deployment-region.ts (#1762), copied so the rig stands alone.
const HOST_REGION_HINTS = { eastus: "enam", eastus2: "enam", centralus: "enam", westus2: "wnam", westus3: "wnam", westeurope: "weur", northeurope: "weur" };
function besideHosts(namespace, name, env) {
  const region = env.AZURE_COMPUTER_REGION;
  const locationHint = region && Object.hasOwn(HOST_REGION_HINTS, region) ? HOST_REGION_HINTS[region] : undefined;
  return locationHint ? namespace.getByName(name, { locationHint }) : namespace.getByName(name);
}

/** The object beside the hosts that holds file `id`: one made for this file (`new`), or one kept awake for all of them (`awake`). */
const carrier = (env, via, id) => besideHosts(env.CARRIER, via === "new" ? `file-${id}` : "awake", env);

/** Holds downloads that have started until the GET for each comes. */
class Holder extends DurableObject {
  held = new Map();

  /** Starts a download; nothing waits for it. */
  hold(id, bytes) {
    const entry = { ready: false };
    entry.body = source(bytes).then((r) => {
      let left = bytes;
      const queue = new TransformStream(
        {
          transform(chunk, c) {
            left -= chunk.byteLength;
            if (left <= 0) entry.ready = true;
            c.enqueue(chunk);
          },
        },
        undefined,
        { highWaterMark: HELD, size: (chunk) => chunk.byteLength },
      );
      return r.body.pipeThrough(queue);
    });
    entry.body.catch(() => {});
    this.held.set(id, entry);
    setTimeout(() => this.held.delete(id), 30_000);
  }

  async colo() {
    const t = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
    return /colo=(\w+)/.exec(t)?.[1] ?? "?";
  }

  async fetch(request) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    const bytes = Number(url.searchParams.get("bytes"));
    const entry = this.held.get(id);
    this.held.delete(id);
    const state = !entry ? "none" : entry.ready ? "ready" : "pending";
    const body = entry ? await entry.body : (await source(bytes)).body;
    return new Response(body, { headers: { "x-held": state, "content-type": "application/octet-stream" } });
  }
}

export class Actor extends Holder {
  /** As the Slack actor accepts a message: the download starts, here or (`via`) in an object beside the hosts, and nothing waits for it. */
  accept(id, bytes, via) {
    if (!via) return this.hold(id, bytes);
    this.ctx.waitUntil(carrier(this.env, via, id).start(id, bytes));
  }

  /** Stands for the check of who asks, which another actor makes. */
  allowed() {
    return true;
  }
}

/** The object beside the hosts. Its GET can come before the actor's call, which crosses an ocean: it then waits for that call. */
export class Carrier extends Holder {
  waiting = new Map();

  start(id, bytes) {
    this.hold(id, bytes);
    this.waiting.get(id)?.();
  }

  async fetch(request) {
    const id = new URL(request.url).searchParams.get("id");
    const early = !this.held.has(id);
    if (early) {
      const started = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), START_MS);
        this.waiting.set(id, () => (clearTimeout(timer), resolve(true)));
      });
      this.waiting.delete(id);
      if (!started) return new Response("never started", { status: 504 });
    }
    const r = await super.fetch(request);
    if (early) r.headers.set("x-held", "early");
    return r;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.RIG_KEY || request.headers.get("authorization") !== `Bearer ${env.RIG_KEY}`) return new Response("no", { status: 401 });
    const region = url.searchParams.get("region");
    const bytes = Number(url.searchParams.get("bytes"));
    if (!REGIONS.includes(region)) return new Response("region", { status: 400 });
    const actor = (name) => env.ACTOR.get(env.ACTOR.idFromName(`${name}-${region}`), { locationHint: region });
    const via = url.searchParams.get("via");
    if (via && via !== "new" && via !== "awake") return new Response("via", { status: 400 });
    if (url.pathname === "/where") {
      const [slack, org, awake, made] = await Promise.all([actor("slack").colo(), actor("org").colo(), carrier(env, "awake").colo(), carrier(env, "new", crypto.randomUUID()).colo()]);
      return Response.json({ edge: request.cf?.colo, actor: slack, org, awake, new: made });
    }
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX) return new Response("bytes", { status: 400 });
    if (url.pathname === "/accept" && request.method === "POST") {
      await actor("slack").accept(url.searchParams.get("id"), bytes, via);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/file") {
      // The session's key says which session asks, and the object knows its file's session, so no other actor is asked.
      if (via) return carrier(env, via, url.searchParams.get("id")).fetch(request);
      await actor("org").allowed();
      return actor("slack").fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
};
