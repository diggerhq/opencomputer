// Throwaway: what a file message's GET costs when the platform passes the bytes on (029 S5). See README.md.
import { DurableObject } from "cloudflare:workers";

// Stands for Slack's file host: public, outside Cloudflare, in us-east-1. Fixed, so this is no open proxy.
const SOURCE = "https://noaa-ghcn-pds.s3.amazonaws.com/ghcnd-stations.txt";
const MAX = 10_000_000;
/** What an unread download may hold in memory; past it, Slack's side waits. */
const HELD = 8 * 1024 * 1024;
const REGIONS = ["enam", "weur"];

const source = async (bytes) => {
  const r = await fetch(SOURCE, { headers: { range: `bytes=0-${bytes - 1}` } });
  if (r.status !== 206) throw new Error(`source answered ${r.status}`);
  return r;
};

export class Actor extends DurableObject {
  held = new Map();

  /** As the Slack actor accepts a message: the download starts and nothing waits for it. */
  accept(id, bytes) {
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

  /** Stands for the check of who asks, which another actor makes. */
  allowed() {
    return true;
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.RIG_KEY || request.headers.get("authorization") !== `Bearer ${env.RIG_KEY}`) return new Response("no", { status: 401 });
    const region = url.searchParams.get("region");
    const bytes = Number(url.searchParams.get("bytes"));
    if (!REGIONS.includes(region)) return new Response("region", { status: 400 });
    const actor = (name) => env.ACTOR.get(env.ACTOR.idFromName(`${name}-${region}`), { locationHint: region });
    if (url.pathname === "/where") return Response.json({ edge: request.cf?.colo, actor: await actor("slack").colo(), org: await actor("org").colo() });
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX) return new Response("bytes", { status: 400 });
    if (url.pathname === "/accept" && request.method === "POST") {
      await actor("slack").accept(url.searchParams.get("id"), bytes);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/file") {
      await actor("org").allowed();
      return actor("slack").fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
};
