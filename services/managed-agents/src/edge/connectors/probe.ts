/**
 * How a server somebody wants to add is signed in to (design 032 §5), found out by asking it: its
 * tools are listed without a credential. A server that wants one and says where to get it speaks
 * OAuth; one that only refuses takes a key in a header.
 */

import type { ConnectorAuth } from "./contract.js";
import { publicFetch, publicHttpsUrl } from "./network.js";
import { readText, RemoteFailure, RemoteServer } from "./remote.js";

const DISCOVERY_MS = 10_000;
const MAX_METADATA_BYTES = 256 * 1024;

/** Throws the `RemoteFailure` of an address that is not a server's. */
export async function authOf(address: string): Promise<ConnectorAuth> {
  try {
    await new RemoteServer({ url: address }, () => undefined).listTools();
    return "none";
  } catch (error) {
    if (!(error instanceof RemoteFailure) || error.trouble !== "sign_in_refused") throw error;
    return /\bresource_metadata\s*=/i.test(error.challenge) || (await publishesSignIn(address)) ? "oauth" : "header";
  }
}

/** The metadata of RFC 9728 or, from before servers had it, RFC 8414 at the server's own origin. */
async function publishesSignIn(address: string): Promise<boolean> {
  const { origin, pathname } = publicHttpsUrl(address);
  const path = pathname.replace(/\/+$/, "");
  const found = await Promise.all([
    has(`${origin}/.well-known/oauth-protected-resource${path}`, "authorization_servers"),
    path ? has(`${origin}/.well-known/oauth-protected-resource`, "authorization_servers") : false,
    has(`${origin}/.well-known/oauth-authorization-server`, "authorization_endpoint"),
  ]);
  return found.includes(true);
}

async function has(address: string, field: string): Promise<boolean> {
  try {
    const response = await publicFetch(address, {
      headers: { accept: "application/json", "user-agent": "OpenComputer" },
      signal: AbortSignal.timeout(DISCOVERY_MS),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return false;
    }
    let text = "";
    await readText(response.body, MAX_METADATA_BYTES, (chunk) => { text += chunk; return false; });
    const document = JSON.parse(text) as Record<string, unknown> | null;
    return document?.[field] !== undefined;
  } catch {
    return false;
  }
}
