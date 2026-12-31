// What each `/work` operation takes and answers, by op (route-table.ts) or mutation name. The published schema
// (opc/schema/computer-api.v1.json) is emitted from these types by scripts/api-schema.ts, and the handlers answer
// through `answerWork` and read their query as a `QueryOf`, so all three are one declaration.
//
// `params` holds the path's parameters, a GET's or DELETE's query and any other method's body. The bounds of a value
// are the handler's, which names them when it refuses one.

import type { DocRev, GrantingInstallation, MutateReply, MutationArgs, MutationName, MutationValues, Overview, Page, Repository, RepositoryChoice, ReviewRow, Row, Start, ThreadLinks } from "../../actors/org/contract.js";
import type { Reply } from "./reply.js";

type Protocol = { protocol: 1 };
/** `1`: the client speaks threads with parents; without it rows come as the tracks and places they were. */
type Things = { things?: "1" };
/** A Doc is named by its thread, or by the track one was (an older client). */
type DocOf = { threadId: string } | { trackId: string };

/** A session's cloud device and its build sandbox, with the tokens that drive this one device. */
export interface StartedDevice {
  id: string;
  platform: "ios" | "android" | "macos";
  /** iOS: the Limrun simulator model (iphone, ipad, watch, iphone-duo…), and its major iOS version when one was asked for. */
  model?: string;
  osVersion?: string;
  apiUrl: string;
  token: string;
  adbUrl?: string;
  stream: { url: string; token: string };
  /** Null when the sandbox did not start: `buildError` says why. */
  build: { kind: string; id: string; apiUrl: string; token: string; attached: boolean } | null;
  buildError?: string;
}
/** `stopped`: false when it was not running. */
export interface StoppedDevice {
  id: string;
  stopped: boolean;
}

export interface WorkOperations {
  "work.threads": {
    params: Things & { limit?: number; earlier?: "1" | "true" | "0" | "false"; done?: "1" | "0"; track?: string; before?: string };
    result: Protocol & { rows: Row[]; next: string | null };
  };
  "work.thread": { params: Things & { sid: string }; result: Protocol & { rows: Row[] } };
  "work.search": { params: Things & { q: string; limit?: number }; result: Protocol & { rows: Row[] } };
  "work.overview": { params: {}; result: Protocol & Overview };
  "work.page": { params: { sid: string }; result: Protocol & { page: Page } };
  "work.start": { params: { sid: string }; result: Protocol & { start: Start } };
  "work.links": { params: { sid: string }; result: Protocol & { links: ThreadLinks } };
  "work.doc": { params: DocOf; result: Protocol & { doc: Row } };
  /** With `rev`, that revision; without, all of them. */
  "work.doc.revisions": { params: DocOf & { rev?: number }; result: Protocol & ({ revisions: DocRev[] } | { revision: DocRev }) };
  /** `ETag` is `head`; `If-None-Match` answers 304. */
  "work.diff": { params: { resultId: string }; result: Protocol & { head: string; diff: string } };
  "work.review": { params: { resultId: string }; result: Protocol & { review: ReviewRow } };
  /** The file's bytes, with its own content type; not JSON. */
  "work.file": { params: { resultId: string }; result: string };
  "work.device.start": { params: { platform?: "ios" | "android" | "macos"; model?: "iphone" | "iphone-se" | "iphone-17e" | "iphone-16-pro-max" | "ipad-pro-13" | "iphone-duo" | "ipad" | "watch"; osVersion?: "17" | "18" | "26" | "27" }; result: StartedDevice };
  "work.device.stop": { params: { deviceId: string; platform?: "ios" | "android" | "macos" }; result: StoppedDevice };
  "work.device.stop_all": { params: {}; result: { stopped: string[] } };
  "work.device.halt": { params: { resultId: string }; result: StoppedDevice };
  "work.voice.token": { params: { use?: "call" | "dictation" }; result: { token: string; id?: string; expiresAt: number; limited: boolean } };
  "work.voice.end": { params: { id: string }; result: { usedMs: number } };
  /** A `turns.send` result, or with status 202 the turn's id while the session's computer wakes. */
  "work.tell": { params: { message: string }; result: { accepted: true; id: string } | Record<string, unknown> };
  "work.repository.get": { params: {}; result: { repository: Repository | null } };
  "work.repository.put": { params: RepositoryChoice; result: { repository: Repository } };
  "work.repositories": { params: { installation?: string; page?: number }; result: { installations: GrantingInstallation[] } };
}
export type WorkOp = keyof WorkOperations;

/** A mutation applied, as Org answers it (`MutateReply`). `version`: the feed version that holds the effect. `replayed`: an earlier request's reply. */
type Applied<V> = Omit<Exclude<MutateReply, { error: unknown }>, "value"> & { value?: V };
export type WorkMutations = { [N in MutationName]: { params: MutationArgs[N]; result: Applied<N extends keyof MutationValues ? MutationValues[N] : unknown> } };

/** A `/work` operation's answer, as declared above. */
export const answerWork = <O extends WorkOp>(out: Reply, _op: O, value: WorkOperations[O]["result"], status = 200): Response => out.send(status, value);

/** A request's query, of which only the operation's declared parameters can be read. */
export interface QueryOf<O extends WorkOp> {
  get(name: Extract<keyof WorkOperations[O]["params"], string>): string | null;
}
