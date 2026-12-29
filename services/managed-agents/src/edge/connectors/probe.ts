/**
 * What a server wants before it lists its tools (design 032 §5), found out by asking it without a
 * credential: null when it lists them, else its `WWW-Authenticate`, which may say where to sign in.
 */

import { RemoteFailure, RemoteServer } from "./remote.js";

/** Throws the `RemoteFailure` of an address that is not a server's. */
export async function challengeOf(address: string): Promise<string | null> {
  try {
    await new RemoteServer({ url: address }, () => undefined).listTools();
    return null;
  } catch (error) {
    if (!(error instanceof RemoteFailure) || error.trouble !== "sign_in_refused") throw error;
    return error.challenge;
  }
}
