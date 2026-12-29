/**
 * Connectors, their connections and grants over the API (design 032 §8): `/v1/connectors…`, and
 * under `/v1/connections` what concerns a connector's. The built-in services' connections share that
 * path and keep their routes: a request that is about one is left to them.
 *
 * Whoever may grant a built-in service may grant here. A machine's key reads which connectors there
 * are and no more.
 */

import { decodeCursor, encodeCursor } from "../../api-objects/list-cursor.js";
import { isPerson } from "../../auth/principal.js";
import { replyTo } from "../../http/api/dispatch.js";
import type { Reply } from "../../http/api/reply.js";
import { asObject, bodyOf, fieldsOf, intParam, invalid, type Invalid } from "../../http/api/request-body.js";
import { isSessionId } from "../../ids/session-ids.js";
import type { ComputerGrantScope } from "../../protocol.js";
import { NO_USER, type RequestIdentity } from "../auth.js";
import type { ComputerGrantAudience } from "../computer-grants.js";
import { CATALOGUE, catalogueAddress, catalogueEntry, entryAt } from "./catalogue.js";
import { connectLink, mayChange } from "./connect-page.js";
import type { Connector, ConnectorGrant, RetryKey, ToolInventory, ToolPin } from "./contract.js";
import { knownNameElsewhere } from "./known-names.js";
import { listAgain } from "./mcp-route.js";
import { AddressRefused, publicHttpsUrl } from "./network.js";
import { discoverSignIn, signInTrouble, type SignInService } from "./oauth.js";
import { challengeOf } from "./probe.js";
import { allInReach } from "./reach.js";
import { RemoteFailure } from "./remote.js";
import { ServiceGrants, type GrantedService, type ServiceConnections } from "./service-grants.js";
import type { ConnectionView, RemoteConnectorStore } from "./store.js";

/** Tells the public edge that the answer is already in the public shape (api-edge/src/managed_agents.ts). */
const PUBLIC_ANSWER = "x-opencomputer-public";
const NAME_MAX = 200;
const PAGE = 50;
const PAGE_MAX = 200;
const DIGESTS_MAX = 1_000;
/** Reading the tools again within this does not ask the server again. */
const LISTING_FRESH_MS = 60_000;

const CONNECTION = /^\/v1\/connections\/(con_[0-9a-f]{32})(?:\/(tools|tools\/(?:un)?approve|grants)|\/grants\/([a-z]+)\/([^/]+))?$/;
/** A built-in service's connection has a bare UUID for an id. Its grants are here; the rest of it is another route's. */
const SERVICE_GRANTS = /^\/v1\/connections\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/(?:(grants)|grants\/([a-z]+)\/([^/]+))$/;

export interface ConnectorRoutesDeps {
  store: RemoteConnectorStore;
  /** Where people open this deployment. */
  origin: string;
  /** What the link to the page a person connects on is sealed with. */
  sealingKey: string | undefined;
  /** Ends a connection of any kind: its credential and its grants. */
  disconnect: (connectionId: string) => Promise<unknown>;
  /** A running thread's names and owner; null for any other. */
  threadAudience: (sessionId: string) => Promise<ComputerGrantAudience | null>;
  /** The names a thread's grants may be stored under. */
  threadNames: (sessionId: string) => Promise<string[]>;
  /** The names a person's own grants of a built-in service may be stored under. */
  grantorNames: (userId: string) => Promise<string[]>;
  /** The built-in services' connections. */
  services: ServiceConnections;
  /** Whether the catalogue's services can be connected here (./catalogue.ts): not without the key it is served with. */
  catalogue?: boolean;
}

interface Caller {
  userId: string;
  admin: boolean;
}

/** The person a request is from; null for a computer, a project or a key nobody made. */
export function personOf({ principal, ocPrincipal, kind, projectId, userId, role }: RequestIdentity): Caller | null {
  const person = !principal && kind === "user" && !projectId && userId !== NO_USER && (!ocPrincipal || isPerson(ocPrincipal));
  return person ? { userId, admin: role === "admin" || ocPrincipal?.admin === true } : null;
}

/** The answer, or null when the request is not about a connector. */
export async function routeConnectors(request: Request, identity: RequestIdentity, deps: ConnectorRoutesDeps): Promise<Response | null> {
  const response = await new ConnectorRoutes(request, new URL(request.url), identity, deps).answer();
  response?.headers.set(PUBLIC_ANSWER, "1");
  return response;
}

class ConnectorRoutes {
  readonly #reply: Reply;
  readonly #store: RemoteConnectorStore;
  readonly #services: ServiceGrants;
  readonly #method: string;
  /**
   * Who asks, when it is a person of the organization. An API key nobody is known to have made is
   * nobody: all such keys would own one another's connections.
   */
  readonly #person: Caller | null;

  constructor(
    private readonly request: Request,
    private readonly url: URL,
    private readonly identity: RequestIdentity,
    private readonly deps: ConnectorRoutesDeps,
  ) {
    this.#reply = replyTo(request);
    this.#store = deps.store;
    this.#services = new ServiceGrants(deps.services, deps);
    this.#method = request.method;
    this.#person = personOf(identity);
  }

  async answer(): Promise<Response | null> {
    const { pathname } = this.url;
    if (pathname === "/v1/connectors") {
      if (this.#method === "GET") return this.#listConnectors();
      if (this.#method === "POST") return this.#person ? this.#addConnector(this.#person) : this.#peopleOnly();
      return this.#noMethod("GET, POST");
    }
    if (pathname === "/v1/connectors/catalogue") return this.#method === "GET" ? this.#listCatalogue() : this.#noMethod("GET");
    const connectorId = /^\/v1\/connectors\/([^/]+)$/.exec(pathname)?.[1];
    if (connectorId) return this.#oneConnector(connectorId);
    if (pathname.startsWith("/v1/connectors/")) return this.#notFound("Route");

    if (pathname === "/v1/connections") {
      if (this.#method === "GET" && this.url.searchParams.has("connector")) {
        return this.#person ? this.#listConnections(this.#person) : this.#peopleOnly();
      }
      if (this.#method !== "POST") return null;
      const body = await bodyOf(this.request.clone() as Request);
      if ("error" in body || asObject(body.value)?.connector === undefined) return null;
      return this.#person ? this.#connect(this.#person) : this.#peopleOnly();
    }
    const match = CONNECTION.exec(pathname) ?? SERVICE_GRANTS.exec(pathname);
    if (!match) return null;
    const [, id = "", part, scope, named = ""] = match;
    const subject = decoded(named);
    if (subject === null) return this.#refuse(invalid("subject", "The subject is not encoded as a path is."));
    const view = await this.#store.view(id);
    // Another kind's, or none's: the built-in services' routes answer where they have one.
    if (!view && this.#method !== "GET" && !part && !scope) return null;
    if (!this.#person) return this.#peopleOnly();
    if (!view) {
      const service = part === "grants" || scope ? await this.#services.connection(id) : null;
      if (!service || (service.ownerUserId !== this.#person.userId && !this.#person.admin)) return this.#notFound("Connection");
      return scope ? this.#oneGrant(this.#person, { service }, scope, subject) : this.#method === "GET" ? this.#listServiceGrants(service) : this.#noMethod("GET");
    }
    if (view.connection.ownerUserId !== this.#person.userId && !this.#person.admin) return this.#notFound("Connection");
    if (scope) return this.#oneGrant(this.#person, view, scope, subject);
    switch (part) {
      case undefined:
        if (this.#method === "GET") return this.#reply.send(200, await this.#connectionOf(view));
        if (this.#method !== "DELETE") return this.#noMethod("GET, DELETE");
        await this.deps.disconnect(id);
        return this.#reply.send(200, await this.#connectionOf((await this.#store.view(id))!));
      case "tools":
        return this.#method === "GET" ? this.#tools(view) : this.#noMethod("GET");
      case "tools/approve":
        return this.#method === "POST" ? this.#approve(this.#person, view) : this.#noMethod("POST");
      case "tools/unapprove":
        return this.#method === "POST" ? this.#unapprove(this.#person, view) : this.#noMethod("POST");
      default:
        return this.#method === "GET" ? this.#listGrants(id) : this.#noMethod("GET");
    }
  }

  // ── Connectors ─────────────────────────────────────────────────────────────

  async #listConnectors(): Promise<Response> {
    if (this.identity.projectId) return this.#peopleOnly();
    const page = this.#page("c", "");
    if ("error" in page) return this.#refuse(page);
    const { items, after } = await this.#store.listConnectors(page.after, page.limit);
    return this.#reply.send(200, { connectors: items.map(connectorOf), nextCursor: after === null ? null : encodeCursor("c", after, "") });
  }

  /** The services that are connected from the catalogue, each with its connector here once somebody added it. */
  async #listCatalogue(): Promise<Response> {
    if (this.identity.projectId) return this.#peopleOnly();
    if (!this.deps.catalogue) return this.#reply.send(200, { services: [] });
    const services = await Promise.all(CATALOGUE.map(async (entry) => ({
      id: entry.id, name: entry.name, connector: (await this.#store.connectorAt(catalogueAddress(entry)))?.id ?? null,
    })));
    return this.#reply.send(200, { services });
  }

  /** A catalogue service's connector, the one there is or a new one. */
  async #addFromCatalogue(person: Caller, id: unknown, others: Record<string, unknown>): Promise<Response> {
    if (Object.values(others).some((value) => value !== undefined)) {
      return this.#refuse(invalid("catalogue", "catalogue is given alone: the service brings its name and address."));
    }
    const entry = typeof id === "string" ? catalogueEntry(id) : undefined;
    if (!entry) return this.#refuse(invalid("catalogue", "catalogue is the id of a service GET /v1/connectors/catalogue lists."));
    if (!this.deps.catalogue) return this.#reply.error(503, "catalogue_unavailable", "The catalogue's services cannot be connected here.");
    const url = catalogueAddress(entry);
    const retry = await this.#retryKey(`connectors:${person.userId}`, { catalogue: entry.id });
    if (retry && "error" in retry) return this.#refuse(retry);
    const before = retry && (await this.#store.madeBefore(retry));
    if (before && "conflict" in before) return this.#reusedKey();
    if (before) return this.#reply.send(before.made ? 201 : 200, connectorOf((await this.#store.connector(before.id))!));
    const { connector, made } = await this.#store.createConnector({
      name: entry.name, url, auth: "catalogue", addedBy: person.userId, ...(retry ? { retry } : {}),
    });
    return this.#reply.send(made ? 201 : 200, connectorOf(connector));
  }

  async #addConnector(person: Caller): Promise<Response> {
    const read = await fieldsOf(this.request, ["name", "url", "auth", "catalogue"]);
    if ("error" in read) return this.#refuse(read);
    const { name, url: address, auth, catalogue } = read.body;
    if (catalogue !== undefined) return this.#addFromCatalogue(person, catalogue, { name, url: address, auth });
    if (!isName(name)) return this.#refuse(invalid("name", `name is a string of 1 to ${NAME_MAX} characters.`));
    if (typeof address !== "string") return this.#refuse(invalid("url", "url is the server's https:// address."));
    if (auth !== undefined && auth !== "header") return this.#refuse(invalid("auth", 'auth is "header", to connect with a key, or left out.'));
    let url: string;
    try {
      url = publicHttpsUrl(address).href;
    } catch (error) {
      if (!(error instanceof AddressRefused)) throw error;
      return this.#refuse(invalid("url", `${error.message}.`));
    }
    if (entryAt(url)) return this.#refuse(invalid("url", "That address is the catalogue's: add the service with catalogue instead."));
    const known = knownNameElsewhere(name, url);
    if (known) return this.#knownName(known);
    const asked = { name: name.trim(), url, auth: auth ?? null };
    const retry = await this.#retryKey(`connectors:${person.userId}`, asked);
    if (retry && "error" in retry) return this.#refuse(retry);
    const before = retry && (await this.#store.madeBefore(retry));
    if (before && "conflict" in before) return this.#reusedKey();
    if (before) return this.#reply.send(before.made ? 201 : 200, connectorOf((await this.#store.connector(before.id))!));
    const there = await this.#store.connectorAt(url, retry ?? undefined);
    if (there) return this.#reply.send(200, connectorOf(there));

    let challenge: string | null;
    let service: SignInService | null = null;
    try {
      challenge = await challengeOf(url);
      if (challenge !== null && auth !== "header") service = await discoverSignIn(url, challenge);
    } catch (error) {
      const trouble = signInTrouble(error);
      if (trouble) return this.#reply.error(422, "server_not_supported", `${trouble} If the server also takes a key, add it with auth "header".`);
      return this.#serverTrouble(error);
    }
    const { connector, made } = await this.#store.createConnector({
      name: asked.name,
      url,
      auth: auth === "header" ? "header" : challenge === null ? "none" : service ? "oauth" : "header",
      ...(service ? { issuer: service.issuer } : {}),
      addedBy: person.userId,
      ...(retry ? { retry } : {}),
    });
    return this.#reply.send(made ? 201 : 200, connectorOf(connector));
  }

  async #oneConnector(id: string): Promise<Response> {
    if (this.identity.projectId) return this.#peopleOnly();
    if (!["GET", "PATCH", "DELETE"].includes(this.#method)) return this.#noMethod("GET, PATCH, DELETE");
    const connector = await this.#store.connector(id);
    if (this.#method !== "GET" && !this.#person) return this.#peopleOnly();
    if (!connector) return this.#notFound("Connector");
    if (this.#method === "GET") return this.#reply.send(200, connectorOf(connector));
    if (!mayChange(connector, this.#person!)) {
      return this.#reply.error(403, "forbidden", "Only who added a connector, or an admin, changes it.");
    }
    if (this.#method === "PATCH") {
      const read = await fieldsOf(this.request, ["name"]);
      if ("error" in read) return this.#refuse(read);
      if (!isName(read.body.name)) return this.#refuse(invalid("name", `name is a string of 1 to ${NAME_MAX} characters.`));
      // A catalogue service is the one its entry names, and may go by that.
      const known = knownNameElsewhere(read.body.name, connector.url);
      if (known && !(connector.auth === "catalogue" && known === entryAt(connector.url)?.name)) return this.#knownName(known);
      const renamed = await this.#store.renameConnector(id, read.body.name.trim());
      return renamed ? this.#reply.send(200, connectorOf(renamed)) : this.#notFound("Connector");
    }
    const outcome = await this.#store.deleteConnector(id);
    if ("deleted" in outcome) return this.#reply.send(204, null);
    if (outcome.refused === "not_found") return this.#notFound("Connector");
    return this.#reply.error(409, "connector_in_use", `Disconnect its connections first: there ${outcome.connections === 1 ? "is 1" : `are ${outcome.connections}`}.`, { connections: outcome.connections });
  }

  // ── Connections ────────────────────────────────────────────────────────────

  /** One's own connections at a connector; an admin's list has everybody's. */
  async #listConnections(person: Caller): Promise<Response> {
    const connectorId = this.url.searchParams.get("connector")!;
    if (!(await this.#store.connector(connectorId))) return this.#notFound("Connector");
    const page = this.#page("n", connectorId);
    if ("error" in page) return this.#refuse(page);
    const { items, after } = await this.#store.listConnections({
      connectorId, ...(person.admin ? {} : { ownerUserId: person.userId }), after: page.after, limit: page.limit,
    });
    return this.#reply.send(200, {
      connections: await Promise.all(items.map((view) => this.#connectionOf(view))),
      nextCursor: after === null ? null : encodeCursor("n", after, connectorId),
    });
  }

  async #connect(person: Caller): Promise<Response> {
    const read = await fieldsOf(this.request, ["connector", "label"]);
    if ("error" in read) return this.#refuse(read);
    const { connector: connectorId, label } = read.body;
    if (typeof connectorId !== "string") return this.#refuse(invalid("connector", "connector is a connector's id."));
    if (label !== undefined && !isName(label)) return this.#refuse(invalid("label", `label is a string of 1 to ${NAME_MAX} characters.`));
    const retry = await this.#retryKey(`connections:${person.userId}`, { connectorId, label: label ?? null });
    if (retry && "error" in retry) return this.#refuse(retry);
    const before = retry && (await this.#store.madeBefore(retry));
    if (before && "conflict" in before) return this.#reusedKey();
    let id = before?.id;
    if (!id) {
      const connector = await this.#store.connector(connectorId);
      const made = connector && (await this.#store.createConnection({
        connectorId, ownerUserId: person.userId, label: label?.trim() ?? connector.name, ...(retry ? { retry } : {}),
      }));
      if (!made) return this.#notFound("Connector");
      id = made.id;
      // Nobody signs in here, so its tools can be reviewed at once. If not now, reading them asks again.
      if (connector.auth === "none") await listAgain(this.#store, id).catch(() => null);
    }
    return this.#reply.send(201, await this.#connectionOf((await this.#store.view(id))!));
  }

  async #connectionOf(view: ConnectionView): Promise<Record<string, unknown>> {
    const { connection } = view;
    return {
      id: connection.id,
      connector: connection.connectorId,
      label: connection.label,
      account: connection.account ?? null,
      owner: connection.ownerUserId,
      scopes: connection.scopes,
      state: connection.state,
      tools: view.tools,
      problem: view.problem,
      next: await this.#next(view),
      createdAt: connection.createdAt,
      updatedAt: connection.updatedAt,
    };
  }

  /** What its owner does now, or null when there is nothing to do. */
  async #next({ connection, connector, tools, lost }: ConnectionView): Promise<Record<string, unknown> | null> {
    const next = (action: string, link: { url: string | null; expiresAt: string | null } = { url: null, expiresAt: null }) => ({ action, ...link });
    if (connection.state === "disconnected") return lost ? next("connect_again") : null;
    if (connector.auth !== "none" && !connection.hasCredential) {
      const action = connector.auth === "header" ? "enter_header" : "sign_in";
      // Only its owner's credential belongs in it.
      if (connection.ownerUserId !== this.#person?.userId) return next(action);
      return next(action, await connectLink(this.deps.sealingKey, this.deps.origin, connector.auth, this.identity.accountId, connection.id));
    }
    return connection.state !== "connected" || tools.changed > 0 || tools.approved === 0 ? next("review_tools") : null;
  }

  // ── Tools ──────────────────────────────────────────────────────────────────

  async #tools({ connection, connector }: ConnectionView): Promise<Response> {
    let inventory = (await this.#store.inventory(connection.id))!;
    const reachable = connection.state !== "disconnected" && (connector.auth === "none" || connection.hasCredential);
    if (reachable && !(inventory.listedAt && Date.parse(inventory.listedAt) > Date.now() - LISTING_FRESH_MS)) {
      try {
        inventory = (await listAgain(this.#store, connection.id)) ?? inventory;
      } catch (error) {
        // What was listed before can still be read, and says when that was.
        if (!inventory.listedAt || !(error instanceof RemoteFailure)) return this.#serverTrouble(error);
      }
    }
    return this.#reply.send(200, toolsOf(inventory));
  }

  async #approve(person: Caller, { connection }: ConnectionView): Promise<Response> {
    if (connection.ownerUserId !== person.userId) return this.#ownersOnly("approves its tools");
    const read = await fieldsOf(this.request, ["revision", "digests"]);
    if ("error" in read) return this.#refuse(read);
    const { revision, digests } = read.body;
    if (!Number.isSafeInteger(revision)) return this.#refuse(invalid("revision", "revision is the number the tools were read with."));
    if (!areDigests(digests)) return this.#refuse(NOT_DIGESTS);
    const outcome = await this.#store.approve(connection.id, revision as number, digests);
    if ("inventory" in outcome) return this.#reply.send(200, toolsOf(outcome.inventory));
    switch (outcome.refused) {
      case "revision_moved":
        return this.#reply.error(409, "revision_moved", "The tools have changed since they were read. Read them again.");
      case "unknown_digest":
        return this.#refuse(UNKNOWN_DIGEST);
      case "not_found":
        return this.#disconnected();
    }
  }

  /** Whatever changed since the tools were read, taking back what one names is safe: no revision is asked for. */
  async #unapprove(person: Caller, { connection }: ConnectionView): Promise<Response> {
    if (connection.ownerUserId !== person.userId) return this.#ownersOnly("takes back the approval of its tools");
    const read = await fieldsOf(this.request, ["digests"]);
    if ("error" in read) return this.#refuse(read);
    const { digests } = read.body;
    if (!areDigests(digests)) return this.#refuse(NOT_DIGESTS);
    const outcome = await this.#store.unapprove(connection.id, digests);
    if ("inventory" in outcome) return this.#reply.send(200, toolsOf(outcome.inventory));
    return outcome.refused === "not_found" ? this.#disconnected() : this.#refuse(UNKNOWN_DIGEST);
  }

  // ── Grants ─────────────────────────────────────────────────────────────────

  async #listGrants(connectionId: string): Promise<Response> {
    const page = this.#page("g", connectionId);
    if ("error" in page) return this.#refuse(page);
    const { items, after } = await this.#store.listGrants(connectionId, page.after, page.limit);
    return this.#reply.send(200, { grants: items.map(grantOf), nextCursor: after === null ? null : encodeCursor("g", after, connectionId) });
  }

  async #listServiceGrants(service: GrantedService): Promise<Response> {
    const page = this.#page("g", service.id);
    if ("error" in page) return this.#refuse(page);
    const { grants, after } = await this.#services.list(service, page.after, page.limit);
    return this.#reply.send(200, { grants: grants.map(grantOf), nextCursor: after === null ? null : encodeCursor("g", after, service.id) });
  }

  async #oneGrant(person: Caller, of: ConnectionView | { service: GrantedService }, scope: string, named: string): Promise<Response> {
    if (this.#method !== "PUT" && this.#method !== "DELETE") return this.#noMethod("PUT, DELETE");
    // A published bot's grants (scope `bot`, design 031) are listed here and changed on the bot.
    if (scope !== "session" && scope !== "user" && scope !== "everyone") return this.#notFound("Grant scope");
    if (scope === "everyone" && named !== "all") return this.#refuse(invalid("subject", "everyone's one subject is all."));
    // A built-in service's grant to a thread its Computer has forgotten is listed under the name it is stored by, and is removed by it.
    const asListed = this.#method === "DELETE" && "service" in of;
    if (scope === "session" && !isSessionId(named) && !asListed) return this.#refuse(invalid("subject", "A session is named by its cs_ id."));
    const subject = scope === "user" && named === "me" ? person.userId : named;
    if (this.#method === "PUT") return this.#grant(person, of, scope, subject);
    if ("connection" in of) return this.#revoke(of.connection.id, scope, subject);
    const left = await this.#services.revoke(of.service, scope, subject, PAGE);
    return left ? this.#reply.send(200, { stillReachedBy: left.map(grantOf) }) : this.#notFound("Grant");
  }

  async #grant(person: Caller, of: ConnectionView | { service: GrantedService }, scope: ComputerGrantScope, subject: string): Promise<Response> {
    if (("service" in of ? of.service : of.connection).ownerUserId !== person.userId) return this.#ownersOnly("grants it");
    if (scope === "everyone" && !person.admin) return this.#reply.error(403, "forbidden", "Only an admin grants a connection to everyone.");
    if (scope === "user" && subject !== person.userId) return this.#reply.error(403, "forbidden", "People grant a connection to themselves only.");
    let thread: ComputerGrantAudience | null = null;
    if (scope === "session") {
      thread = await this.deps.threadAudience(subject);
      if (!thread || ![thread.ownerId, ...(thread.ownerIds ?? [])].includes(person.userId)) return this.#notFound("Running session");
    }
    const read = await fieldsOf(this.request, scope === "everyone" && "connection" in of ? ["tools"] : []);
    if ("error" in read) return this.#refuse(read);
    if ("service" in of) {
      const names = await this.deps.grantorNames(person.userId);
      // As a grant made in the thread names it: once, whichever way it was made.
      const grant = await this.#services.grant(of.service, scope, thread?.sessionKey ?? subject, names);
      return grant
        ? this.#reply.send(200, grantOf(grant))
        : this.#reply.error(409, "connection_not_connected", "The account is not connected, or its service cannot be granted.");
    }
    const { tools } = read.body;
    if (tools !== undefined && !arePins(tools)) return this.#refuse(invalid("tools", "tools is a list of {name, digest}."));
    const outcome = await this.#store.grant({
      connectionId: of.connection.id, scope, subject, grantedBy: person.userId, ...(tools ? { tools } : {}),
    });
    if ("grant" in outcome) return this.#reply.send(200, grantOf(outcome.grant));
    switch (outcome.refused) {
      case "not_connected":
        return this.#reply.error(409, "connection_not_connected", "The connection has no approved tools yet, or is disconnected.");
      case "no_approved_tools":
        return this.#reply.error(409, "no_approved_tools", "None of the connection's tools is approved now. Approve some first.");
      case "tool_not_approved":
        return this.#reply.error(409, "tool_not_approved", "Only definitions that are approved now can be granted.", { field: "tools" });
      case "not_found":
        return this.#notFound("Connection");
    }
  }

  /** Answers with what is left: removing one grant does not mean the thread lost the connection. */
  async #revoke(connectionId: string, scope: ComputerGrantScope, subject: string): Promise<Response> {
    let revoked = false;
    for (const name of scope === "session" ? await this.deps.threadNames(subject) : [subject]) {
      revoked = (await this.#store.revoke(connectionId, scope, name)) || revoked;
    }
    if (!revoked) return this.#notFound("Grant");
    const left = await this.#store.grants(connectionId);
    const thread = scope === "session" ? await this.deps.threadAudience(subject) : null;
    const reaching = scope !== "session" ? left : thread ? allInReach(left, thread) : [];
    return this.#reply.send(200, { stillReachedBy: reaching.slice(0, PAGE).map(grantOf) });
  }

  // ── Requests and refusals ──────────────────────────────────────────────────

  #page(kind: string, filter: string): { after: number; limit: number } | Invalid {
    const limit = intParam(this.url.searchParams, "limit", 1, PAGE_MAX);
    if (limit === null) return invalid("limit", `limit is a number from 1 to ${PAGE_MAX}.`);
    const cursor = this.url.searchParams.get("cursor");
    const after = cursor === null ? 0 : decodeCursor(kind, cursor, filter);
    if (after === null) return { error: [400, "invalid_cursor", "The cursor is not one of this list's.", { field: "cursor" }] };
    return { after, limit: limit ?? PAGE };
  }

  async #retryKey(caller: string, asked: unknown): Promise<RetryKey | Invalid | null> {
    const key = this.request.headers.get("idempotency-key");
    if (key === null) return null;
    if (!/^[\x20-\x7e]{1,255}$/.test(key)) return invalid("Idempotency-Key", "Idempotency-Key is 1 to 255 printable characters.");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(asked)));
    return { caller, key, body: [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("") };
  }

  #serverTrouble(error: unknown): Response {
    if (!(error instanceof RemoteFailure)) throw error;
    const message = `${error.message}.`;
    switch (error.trouble) {
      case "address_refused":
        return this.#refuse(invalid("url", message));
      case "sign_in_refused":
        return this.#reply.error(409, "sign_in_refused", message);
      case "not_mcp":
      case "too_large":
        return this.#reply.error(422, "server_not_supported", message);
      case "unreachable":
      case "cut_off":
        return this.#reply.error(502, "server_unreachable", message, { retryable: true });
    }
  }

  #refuse = ({ error }: Invalid): Response => this.#reply.error(...error);
  #notFound = (what: string): Response => this.#reply.error(404, "not_found", `${what} not found.`);
  #reusedKey = (): Response => this.#reply.error(409, "idempotency_conflict", "This Idempotency-Key was used with another request.");
  #peopleOnly = (): Response => this.#reply.error(403, "forbidden", "Connections are made and granted by people, not by a session's or project's key, nor by an API key that names nobody as its creator.");
  #knownName = (service: string): Response =>
    this.#refuse(invalid("name", `${service} is the name of a service this server is not at. Choose a name that says what it is.`));
  #disconnected = (): Response => this.#reply.error(409, "connection_disconnected", "The connection is disconnected.");
  #ownersOnly = (does: string): Response => this.#reply.error(403, "forbidden", `Only the person whose connection this is ${does}.`);
  #noMethod(allow: string): Response {
    const response = this.#reply.error(405, "method_not_allowed", `Use ${allow}.`);
    response.headers.set("allow", allow);
    return response;
  }
}

const isName = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= NAME_MAX;

/** A part of a path as it was before it was encoded; null when it cannot have been. */
function decoded(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

const UNKNOWN_DIGEST = invalid("digests", "digests names a definition that is not among the tools.");
const NOT_DIGESTS = invalid("digests", `digests is a list of 1 to ${DIGESTS_MAX} tools' digests.`);
const areDigests = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= DIGESTS_MAX && value.every((digest) => typeof digest === "string");

const arePins = (value: unknown): value is ToolPin[] =>
  Array.isArray(value) && value.length > 0 && value.length <= DIGESTS_MAX &&
  value.every((pin) => typeof pin?.name === "string" && typeof pin.digest === "string" && Object.keys(pin).length === 2);

/** A catalogue service's address is the platform's own placeholder, so it is named by the entry instead. */
const connectorOf = (connector: Connector) => ({ ...connector, issuer: connector.issuer ?? null, catalogue: connector.auth === "catalogue" ? entryAt(connector.url)?.id ?? null : null });

const toolsOf = ({ revision, listedAt, tools }: ToolInventory) => ({
  revision,
  listedAt,
  tools: tools.map((tool) => ({ ...tool, previous: tool.previous ?? null })),
});

const grantOf = ({ scope, subject, tools, scopes, grantedBy, createdAt, updatedAt }: Omit<ConnectorGrant, "connectionId" | "ownerUserId">) => ({
  scope,
  subject: scope === "everyone" ? "all" : subject,
  tools: tools ?? null,
  scopes: scopes ?? null,
  grantedBy,
  createdAt,
  updatedAt,
});
