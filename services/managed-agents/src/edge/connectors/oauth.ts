/**
 * The platform as an OAuth client of a connector's server (design 032 §5, MCP 2026-07-28): finding who
 * signs people in for it, being known there as a client, and getting tokens. No storage and no pages.
 *
 * Nothing said by one party stands in for another: metadata is used only under the issuer it was asked
 * for, and only a tokens' endpoint named there is sent a code, a refresh token or a client's secret.
 */

import { base64UrlToBytes, bytesToBase64Url } from "../../crypto/seal.js";
import { AddressRefused, SentElsewhere, publicFetch, publicHttpsUrl } from "./network.js";
import { readText } from "./remote.js";

const REQUEST_MS = 10_000;
const MAX_DOCUMENT_BYTES = 512 * 1024;
const MAX_ISSUERS = 3;
const MAX_TOKEN = 16 * 1024;
const MAX_SCOPES = 200;
/** A token this close to its end is renewed before it is used. */
export const RENEW_BEFORE_MS = 60_000;
export const CLIENT_NAME = "OpenComputer";

/** The server's sign-in cannot be used; the message says why, to the person. */
export class SignInUnusable extends Error {}
/** The tokens' endpoint answered, and not as one: it may be somewhere else now. */
export class NoTokensThere extends SignInUnusable {
  /** `unexplained`: it gave a status and no reason, so the same request may do later. */
  constructor(message: string, readonly unexplained = false) {
    super(message);
  }
}
export const noTokensThere = (error: unknown): boolean => error instanceof NoTokensThere || error instanceof SentElsewhere;

export type ClientAuthMethod = "none" | "client_secret_basic" | "client_secret_post";

/** The platform as one issuer knows it. */
export interface OAuthClient {
  id: string;
  secret?: string;
  method: ClientAuthMethod;
}

/** Who signs people in for a server, as its metadata says now. */
export interface SignInService {
  issuer: string;
  /** What the token is for: the server, as it names itself. */
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  /** It reads a client's metadata from the client's own address. */
  readsClientDocument: boolean;
  /** Its answers name it, so one that does not is refused. */
  namesItself: boolean;
  methods?: string[];
  scopes: string[];
}

export interface OAuthCredential {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  /** All that renewing it takes, as it was when the person signed in. */
  tokenEndpoint: string;
  resource: string;
  client: OAuthClient;
}

export interface SignedIn {
  credential: OAuthCredential;
  scopes: string[];
  account?: { id: string; name: string };
}

/** What finishing a sign-in takes, kept while the person is at the service. */
export interface SignIn {
  verifier: string;
  /** Where the service sends the person back to. */
  callback: string;
  issuer: string;
  namesItself: boolean;
  tokenEndpoint: string;
  resource: string;
  client: OAuthClient;
  /** Typed in by the person, and not yet known to be right. */
  clientEntered: boolean;
  scopes: string[];
}

type Document = Record<string, unknown>;

// ── Who signs people in ──────────────────────────────────────────────────────

/** One parameter of a `WWW-Authenticate`. */
export function challengeParameter(challenge: string, name: string): string | undefined {
  const found = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s,"]+))`, "i").exec(challenge);
  return found?.[1]?.replace(/\\(.)/g, "$1") ?? found?.[2];
}

export const scopesIn = (value: unknown): string[] =>
  typeof value === "string" ? [...new Set(value.split(/[\s,]+/).filter((scope) => /^[\x21\x23-\x5b\x5d-\x7e]{1,300}$/.test(scope)))].slice(0, MAX_SCOPES) : [];

/**
 * The sign-in a server publishes, or null when it publishes none. `issuer`: the one its connector was
 * added with, which is the only one then used.
 */
export async function discoverSignIn(address: string, challenge: string, issuer?: string): Promise<SignInService | null> {
  const server = publicHttpsUrl(address);
  const stated = challengeParameter(challenge, "resource_metadata");
  const path = server.pathname === "/" ? "" : server.pathname;
  const places = stated ? [stated] : [...new Set([path, ""])].map((at) => `${server.origin}/.well-known/oauth-protected-resource${at}`);
  let resource: Document | null = null;
  for (const place of places) {
    const document = await publicDocument(place);
    if (Array.isArray(document?.authorization_servers)) {
      resource = document;
      break;
    }
  }
  if (!resource) {
    if (stated) throw new SignInUnusable("The server says where its sign-in is described, but no description is there");
    // Servers from before protected resources had metadata are their own issuer.
    const found = (await issuerMetadata(server.origin)) ?? (await issuerMetadata(`${server.origin}/`));
    if (!found) return null;
    if (issuer && found.issuer !== issuer) throw new SignInUnusable(MOVED);
    return serviceFrom(found, server.href, scopesIn(challengeParameter(challenge, "scope")));
  }
  if (!covers(resource.resource, server)) throw new SignInUnusable("The server's sign-in is described for another address");
  const issuers = (resource.authorization_servers as unknown[]).filter((each): each is string => typeof each === "string");
  if (issuer && !issuers.includes(issuer)) throw new SignInUnusable(MOVED);
  const asked = scopesIn(challengeParameter(challenge, "scope"));
  const scopes = asked.length ? asked : scopesIn(Array.isArray(resource.scopes_supported) ? resource.scopes_supported.join(" ") : "");
  for (const each of issuer ? [issuer] : issuers.slice(0, MAX_ISSUERS)) {
    const metadata = await issuerMetadata(each);
    if (metadata) return serviceFrom(metadata, resource.resource as string, scopes);
  }
  throw new SignInUnusable("The service that signs people in for this server does not describe itself");
}

const MOVED = "The server now has another service sign people in. Add it as a new connector";

/** A resource's metadata is for the address asked, or for one above it at the same origin. */
function covers(resource: unknown, server: URL): boolean {
  try {
    const named = new URL(String(resource));
    const slashed = (path: string) => (path.endsWith("/") ? path : `${path}/`);
    return named.origin === server.origin && slashed(server.pathname).startsWith(slashed(named.pathname));
  } catch {
    return false;
  }
}

/** An issuer's own metadata; one that names another issuer is not it. */
async function issuerMetadata(issuer: string): Promise<Document | null> {
  const { origin, pathname } = publicHttpsUrl(issuer);
  const path = pathname.replace(/\/+$/, "");
  const places = [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    ...(path ? [`${origin}${path}/.well-known/openid-configuration`] : []),
  ];
  for (const place of places) {
    const document = await publicDocument(place);
    if (document?.issuer === issuer) return document;
  }
  return null;
}

function serviceFrom(metadata: Document, resource: string, scopes: string[]): SignInService {
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((each): each is string => typeof each === "string") : undefined);
  const endpoint = (field: string) => {
    if (typeof metadata[field] !== "string") throw new SignInUnusable("The service that signs people in for this server does not say where");
    return publicHttpsUrl(metadata[field]).href;
  };
  if (!strings(metadata.code_challenge_methods_supported)?.includes("S256")) {
    throw new SignInUnusable("The service that signs people in for this server does not support PKCE, without which a sign-in can be stolen");
  }
  const refreshes = strings(metadata.scopes_supported)?.includes("offline_access") ? ["offline_access"] : [];
  const methods = strings(metadata.token_endpoint_auth_methods_supported);
  return {
    issuer: metadata.issuer as string,
    resource,
    authorizationEndpoint: endpoint("authorization_endpoint"),
    tokenEndpoint: endpoint("token_endpoint"),
    ...(metadata.registration_endpoint ? { registrationEndpoint: endpoint("registration_endpoint") } : {}),
    readsClientDocument: metadata.client_id_metadata_document_supported === true,
    namesItself: metadata.authorization_response_iss_parameter_supported === true,
    ...(methods ? { methods } : {}),
    // With none to name, the service gives what it gives by default; offline_access alone would ask for less.
    scopes: scopes.length ? [...new Set([...scopes, ...refreshes])] : [],
  };
}

async function publicDocument(address: string): Promise<Document | null> {
  try {
    const { status, document } = await exchange(address, { headers: { accept: "application/json" } });
    return status === 200 ? document : null;
  } catch {
    return null;
  }
}

async function exchange(address: string, init: { method?: string; headers: Record<string, string>; body?: string }): Promise<{ status: number; document: Document | null }> {
  const signal = AbortSignal.timeout(REQUEST_MS);
  const response = await publicFetch(address, { ...init, headers: { ...init.headers, "user-agent": CLIENT_NAME }, signal });
  let text = "";
  if (response.body) await readText(response.body, MAX_DOCUMENT_BYTES, (chunk) => { text += chunk; return false; });
  let document: unknown = null;
  try {
    document = JSON.parse(text);
  } catch {
    // Not JSON: the status is all it says.
  }
  return { status: response.status, document: document && typeof document === "object" && !Array.isArray(document) ? (document as Document) : null };
}

// ── The platform as a client ─────────────────────────────────────────────────

/** Where the platform is a client of one connector's service. */
export interface ClientPlace {
  origin: string;
  connectorId: string;
}

/**
 * Each connector has an address of its own to come back to, and is a client of its own. A service that
 * passes a person on to another connector's service then has the code sent to that other connector, where
 * this sign-in's state is refused (RFC 9700 4.4). People register it in their own apps, so it stays.
 */
const placeAddress = ({ origin, connectorId }: ClientPlace, page: string) => `${origin}/api/managed-agents/connect/${connectorId}/${page}`;
export const callbackAddress = (place: ClientPlace) => placeAddress(place, "callback");
const clientDocumentAddress = (place: ClientPlace) => placeAddress(place, "client.json");

const clientMetadata = (place: ClientPlace) => ({
  client_name: CLIENT_NAME,
  client_uri: place.origin,
  redirect_uris: [callbackAddress(place)],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
});

/** What the platform is, for a service that reads it from us instead of registering us. */
export const clientDocument = (place: ClientPlace) => ({
  client_id: clientDocumentAddress(place),
  ...clientMetadata(place),
  token_endpoint_auth_method: "none",
});

/** The client a service will read about at our address, when it does that and can reach it. */
export function documentedClient(service: SignInService, place: ClientPlace): OAuthClient | null {
  if (!service.readsClientDocument) return null;
  try {
    return { id: publicHttpsUrl(clientDocumentAddress(place)).href, method: "none" };
  } catch {
    return null;
  }
}

/** Registers the platform at a service that lets anyone; null when it will not have us. */
export async function registerClient(service: SignInService, place: ClientPlace): Promise<{ client: OAuthClient; expiresAt?: number } | null> {
  if (!service.registrationEndpoint) return null;
  const method = service.methods?.includes("none") ? "none" : methodWithSecret(service);
  const { status, document } = await exchange(service.registrationEndpoint, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ ...clientMetadata(place), application_type: "web", token_endpoint_auth_method: method }),
  });
  if (status >= 500 || status === 429) throw new SignInUnusable("The service that signs people in could not register us now. Try again later");
  if (status >= 300 || typeof document?.client_id !== "string") return null;
  const secret = typeof document.client_secret === "string" && document.client_secret ? document.client_secret : undefined;
  const given = document.token_endpoint_auth_method;
  const known = given === "none" || given === "client_secret_basic" || given === "client_secret_post" ? given : method;
  const ends = Number(document.client_secret_expires_at);
  return {
    client: { id: document.client_id, ...(secret && known !== "none" ? { secret } : {}), method: secret ? known : "none" },
    ...(secret && ends > 0 ? { expiresAt: ends * 1000 } : {}),
  };
}

/** A client a person made at the service and typed in. */
export const enteredClient = (service: SignInService, id: string, secret: string): OAuthClient =>
  secret ? { id, secret, method: methodWithSecret(service) } : { id, method: "none" };

const methodWithSecret = ({ methods }: SignInService): ClientAuthMethod =>
  !methods || methods.includes("client_secret_basic") || !methods.includes("client_secret_post") ? "client_secret_basic" : "client_secret_post";

// ── Codes and tokens ─────────────────────────────────────────────────────────

export async function authorizationAddress(
  service: SignInService,
  input: { client: OAuthClient; callback: string; state: string; verifier: string; scopes: string[] },
): Promise<string> {
  const url = new URL(service.authorizationEndpoint);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input.verifier));
  const parameters: Record<string, string> = {
    response_type: "code",
    client_id: input.client.id,
    redirect_uri: input.callback,
    state: input.state,
    code_challenge: bytesToBase64Url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    resource: service.resource,
    ...(input.scopes.length ? { scope: input.scopes.join(" ") } : {}),
    // OpenID gives a refresh token only for a consent just given.
    ...(input.scopes.includes("offline_access") ? { prompt: "consent" } : {}),
  };
  for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
  return url.href;
}

/** `refused`: the service's own error code. Anything else about a request that failed is thrown. */
export type TokenAnswer = { document: Document } | { refused: string };

async function requestTokens(endpoint: string, client: OAuthClient, parameters: Record<string, string>): Promise<TokenAnswer> {
  const body = new URLSearchParams(parameters);
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
  if (client.method === "client_secret_basic" && client.secret) {
    const encoded = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
    headers.authorization = `Basic ${btoa(`${encoded(client.id)}:${encoded(client.secret)}`)}`;
  } else {
    body.set("client_id", client.id);
    if (client.secret) body.set("client_secret", client.secret);
  }
  const { status, document } = await exchange(endpoint, { method: "POST", headers, body: body.toString() });
  // Some say what is wrong under a 200.
  if (typeof document?.error === "string" && status < 500 && status !== 429) return { refused: document.error.slice(0, 100) };
  if (status !== 200 || !document) {
    const message = `The service that signs people in answered ${status}`;
    throw status >= 500 || status === 429 || status === 408 ? new SignInUnusable(message) : new NoTokensThere(message, true);
  }
  return { document };
}

function credentialFrom(document: Document, kept: Omit<OAuthCredential, "accessToken" | "expiresAt">): OAuthCredential {
  const { access_token: accessToken, refresh_token: refreshToken, token_type: type, expires_in: lasts } = document;
  const usable = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_TOKEN && /^[\x21-\x7e]+$/.test(value);
  if (!usable(accessToken) || (type !== undefined && !/^bearer$/i.test(String(type)))) {
    throw new NoTokensThere("The service that signs people in gave no token that can be used");
  }
  const seconds = Number(lasts);
  return {
    ...kept,
    accessToken,
    ...(usable(refreshToken) ? { refreshToken } : {}),
    ...(seconds > 0 ? { expiresAt: Date.now() + seconds * 1000 } : {}),
  };
}

export async function redeemCode(input: SignIn, code: string): Promise<{ signedIn: SignedIn } | { refused: string }> {
  const { tokenEndpoint, resource, client } = input;
  const answer = await requestTokens(tokenEndpoint, client, {
    grant_type: "authorization_code",
    code,
    redirect_uri: input.callback,
    code_verifier: input.verifier,
    resource,
  });
  if ("refused" in answer) return answer;
  const account = accountOf(answer.document.id_token, input.issuer, client.id);
  return {
    signedIn: {
      credential: credentialFrom(answer.document, { tokenEndpoint, resource, client }),
      scopes: typeof answer.document.scope === "string" ? scopesIn(answer.document.scope) : input.scopes, // unsaid, it is what was asked
      ...(account ? { account } : {}),
    },
  };
}

export async function renewTokens(credential: OAuthCredential & { refreshToken: string }): Promise<{ credential: OAuthCredential; scopes?: string[] } | { refused: string }> {
  const { tokenEndpoint, resource, client, refreshToken } = credential;
  const answer = await requestTokens(tokenEndpoint, client, { grant_type: "refresh_token", refresh_token: refreshToken, resource });
  if ("refused" in answer) return answer;
  return {
    // A service that does not rotate refresh tokens sends none, and the old one stays.
    credential: credentialFrom(answer.document, { tokenEndpoint, resource, client, refreshToken }),
    ...(typeof answer.document.scope === "string" ? { scopes: scopesIn(answer.document.scope) } : {}),
  };
}

/** Who signed in, where the service says. The token came from it directly, so its signature adds nothing (OpenID Connect Core 3.1.3.7). */
function accountOf(idToken: unknown, issuer: string, clientId: string): { id: string; name: string } | undefined {
  if (typeof idToken !== "string") return undefined;
  try {
    const claims = JSON.parse(new TextDecoder().decode(base64UrlToBytes(idToken.split(".")[1]!))) as Document;
    if (claims.iss !== issuer || ![claims.aud].flat().includes(clientId) || typeof claims.sub !== "string") return undefined;
    const name = [claims.email, claims.preferred_username, claims.name].find((each) => typeof each === "string" && each) ?? claims.sub;
    return { id: claims.sub.slice(0, 255), name: String(name).slice(0, 200) };
  } catch {
    return undefined;
  }
}

/** What to tell a person whose sign-in could not be used, or null when it is a fault of ours. */
export const signInTrouble = (error: unknown): string | null =>
  error instanceof SignInUnusable || error instanceof AddressRefused ? `${error.message}.` : null;
