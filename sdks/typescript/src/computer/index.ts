// `@opencomputer/sdk/computer`: the client of tracks and threads (spec section 42.1).
// The wire contract, as a client sees it: spec sections 35 (rows), 37 (HTTP), 38 (socket),
// 39 (mutations) and 42.1 (this SDK). Shared by the client and the surface's store.

export * from "./session-objects.js";
export * from "./bot-objects.js";
export * from "./feed-rows.js";
export * from "./http-bodies.js";
// Mutations (section 39; routes in section 37.3): the server's table, copied.
export type { MutationArgs, MutationName, MutationValues, NeedOption, ThingRefusal } from "./mutation-table.js";
export { EDGE_MUTATIONS, MUTATION_ROUTES, MUTATION_ROUTES_ALSO, MUTATION_TABLE, NEED_OPTIONS_MAX, NEEDS_OPEN_MAX, THREAD_DEPTH_MAX, matchMutation, mutationRequest } from "./mutation-table.js";
// What is derived from rows (design 026 3.2): `derive.index(rows)`, then `derive.homeOf`, `derive.listOf`, `derive.stateOf`, …
export * as derive from "./derive.js";
export * from "./socket-frames.js";
export * from "./client-interface.js";
export * from "./review.js";
export { createClient } from "./client.js";
export { memoryStorage } from "./memory-storage.js";
export { ATTACHMENTS_PER_MESSAGE } from "./attachments.js";
export { makeId } from "./ids.js";
