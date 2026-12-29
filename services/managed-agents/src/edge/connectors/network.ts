/**
 * Every request to an address somebody typed goes through here (design 032 §5): public HTTPS only,
 * its addresses looked up for each request, and nothing followed to another origin.
 *
 * A Worker cannot pin the address it looked up, so between the lookup and the connection a name can
 * still move. What it could then reach is what Cloudflare's network reaches, which has no route to
 * our private networks.
 */

const RESOLVER = "https://cloudflare-dns.com/dns-query";
const MAX_REDIRECTS = 3;
const MAX_URL = 2_048;

export class AddressRefused extends Error {}
/** What was at the address is at another now, where nothing is sent. */
export class SentElsewhere extends AddressRefused {}

/** Headers the platform, the protocol or the network on the way sets: a key under one would change the request. */
const NOT_FOR_KEYS =
  /^(?:host|connection|keep-alive|te|trailer|transfer-encoding|upgrade|expect|via|forwarded|range|if-.*|accept|accept-.*|content-.*|mcp-.*|user-agent|cookie|cookie2|set-cookie|origin|referer|proxy-.*|sec-.*|cf-.*|x-forwarded-.*|x-real-ip|x-http-method.*|x-method-override)$/i;

/** Whether a person may name this header to carry their key. */
export const mayCarryKey = (name: string): boolean => /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(name) && !NOT_FOR_KEYS.test(name);

/** The one way an address is written down, or `AddressRefused` saying what is wrong with it. */
export function publicHttpsUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new AddressRefused("That is not a web address");
  }
  if (url.protocol !== "https:") throw new AddressRefused("The address must start with https://");
  if (url.username || url.password) throw new AddressRefused("The address must not hold a name or password");
  if (url.port) throw new AddressRefused("The address must use the standard port, 443");
  if (url.href.length > MAX_URL) throw new AddressRefused("The address is too long");
  const host = url.hostname.replace(/\.$/, "");
  if (host.startsWith("[") || /^[\d.]+$/.test(host) || !host.includes(".") || /\.(?:localhost|local|internal|home\.arpa)$/.test(host)) {
    throw new AddressRefused("The address must be a public host name");
  }
  url.hostname = host;
  url.hash = "";
  return url;
}

const PRIVATE_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
];

const v4 = (address: string) => address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);

export function isPublicAddress(address: string): boolean {
  if (/^\d+(?:\.\d+){3}$/.test(address)) {
    const value = v4(address);
    return !PRIVATE_V4.some(([base, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(v4(base) / 2 ** (32 - bits)));
  }
  // Global unicast is 2000::/3; of it, not Teredo, documentation or 6to4, which can carry a private IPv4 address.
  const [first = "", second = ""] = address.toLowerCase().split(":");
  const head = parseInt(first, 16);
  if (!(head >= 0x2000 && head <= 0x3fff) || head === 0x2002 || head === 0x3fff) return false;
  const next = second === "" ? 0 : parseInt(second, 16);
  return !(head === 0x2001 && (next < 0x200 || next === 0xdb8));
}

async function resolve(host: string, type: "A" | "AAAA", signal: AbortSignal): Promise<string[]> {
  const response = await fetch(`${RESOLVER}?name=${encodeURIComponent(host)}&type=${type}`, {
    headers: { accept: "application/dns-json" },
    signal,
  });
  if (!response.ok) throw new Error(`The resolver answered ${response.status}`);
  const answer = (await response.json()) as { Answer?: Array<{ type: number; data: string }> };
  return (answer.Answer ?? []).filter((record) => record.type === (type === "A" ? 1 : 28)).map((record) => record.data);
}

async function requirePublic(url: URL, signal: AbortSignal): Promise<void> {
  const lookups = Promise.all([resolve(url.hostname, "A", signal), resolve(url.hostname, "AAAA", signal)]);
  const addresses = (await lookups.catch(() => {
    throw new AddressRefused("The server's name could not be looked up");
  })).flat();
  if (addresses.length === 0) throw new AddressRefused("The server's name has no address");
  if (!addresses.every(isPublicAddress)) throw new AddressRefused("The server is not on the public internet");
}

/** `fetch`, for an address somebody typed. A redirect within the origin is followed with the same request. */
export async function publicFetch(address: string, init: RequestInit & { signal: AbortSignal; body?: string }): Promise<Response> {
  let url = publicHttpsUrl(address);
  await requirePublic(url, init.signal);
  for (let hop = 0; ; hop += 1) {
    const response = await fetch(url.href, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    const next = location ? new URL(location, url) : null;
    if (!next || next.origin !== url.origin) throw new SentElsewhere("The server sent the request on to another address");
    if (hop === MAX_REDIRECTS) throw new AddressRefused("The server redirected too many times");
    url = next;
  }
}
