// `GET /work/results/{id}/diff` (spec 37.1).

import { LIVE_PROTOCOL } from "../../actors/live/contract.js";
import type { OrgRpc } from "../../actors/org/contract.js";
import type { Principal } from "../../auth/principal.js";
import { pullAccess, type PullEnv } from "./pull-access.js";
import type { RepoCall } from "../../edge/github-pull.js";
import type { Reply } from "./reply.js";
import { PATH_ID } from "./route-table.js";
import { answerWork } from "./work-operations.js";

/** What the diff reads: the actors, and the legacy account object that mints installation tokens. */
export type ResultDiffEnv = PullEnv;

/**
 * `GET /work/results/{id}/diff` (spec 37.1): the result's pull request diff, fetched with an
 * installation token as the Computer gets one. `ETag` is the head commit.
 */
export async function resultDiff(request: Request, env: ResultDiffEnv, p: Principal, resultId: string, org: () => OrgRpc, out: Reply): Promise<Response> {
  if (!PATH_ID.resultId!(resultId)) return out.error(404, "not_found", "No such result.");
  const row = await org().result(p, resultId);
  const pull = await pullAccess(env, p, row, { contents: "read", pull_requests: "read" }, org, out);
  if (pull instanceof Response) return pull;
  const { unavailable } = pull;
  const github = (accept: string) => pull.github(`/pulls/${pull.number}`, { accept });
  const meta = await github("application/vnd.github+json").catch(() => null);
  if (meta?.status === 404) return out.error(404, "not_found", "No such pull request.");
  if (!meta?.ok) return unavailable();
  const body = (await meta.json()) as { head?: { sha?: unknown }; changed_files?: unknown };
  const head = body.head?.sha;
  if (typeof head !== "string") return unavailable();
  const etag = `"${head}"`;
  if (request.headers.get("if-none-match") === etag) {
    const response = out.send(304, null);
    response.headers.set("etag", etag);
    return response;
  }
  const whole = await github("application/vnd.github.diff").catch(() => null);
  // GitHub refuses a diff over 20,000 lines or 300 files with 406; build it from the files list instead.
  const diff = whole?.ok ? await whole.text() : whole?.status === 406 ? await diffFromFiles(pull.github, pull.number, body.changed_files) : null;
  if (diff === null) return unavailable();
  const response = answerWork(out, "work.diff", { protocol: LIVE_PROTOCOL, head, diff });
  response.headers.set("etag", etag);
  return response;
}

type PullFile = { filename: string; previous_filename?: string; status: string; patch?: string };

/** GitHub lists at most 3,000 of a pull request's files, 100 a page. */
const FILES_PAGE = 100;
const FILES_MAX = 3_000;

/**
 * The pull request's diff put together from `GET /pulls/{n}/files`, which answers when the whole
 * diff is too large. A file whose patch GitHub leaves out (binary, or too large itself) keeps its
 * header, so it is still listed. Null when a page does not come.
 */
export async function diffFromFiles(github: RepoCall, number: number | string, changedFiles: unknown): Promise<string | null> {
  const count = typeof changedFiles === "number" && changedFiles > 0 ? Math.min(changedFiles, FILES_MAX) : FILES_PAGE;
  const pages = await Promise.all(
    Array.from({ length: Math.ceil(count / FILES_PAGE) }, async (_, i) => {
      const r = await github(`/pulls/${number}/files?per_page=${FILES_PAGE}&page=${i + 1}`, { accept: "application/vnd.github+json" }).catch(() => null);
      return r?.ok ? ((await r.json()) as PullFile[]) : null;
    }),
  );
  if (pages.some((p) => p === null)) return null;
  return pages.flatMap((p) => p!).map(fileDiff).join("");
}

function fileDiff(f: PullFile): string {
  const from = f.previous_filename ?? f.filename;
  const lines = [`diff --git a/${from} b/${f.filename}`];
  if (f.status === "added") lines.push("new file mode 100644");
  if (f.status === "removed") lines.push("deleted file mode 100644");
  if (f.previous_filename) lines.push(`rename from ${from}`, `rename to ${f.filename}`);
  if (f.patch) {
    lines.push(f.status === "added" ? "--- /dev/null" : `--- a/${from}`, f.status === "removed" ? "+++ /dev/null" : `+++ b/${f.filename}`, f.patch);
  } else if (f.status !== "renamed") {
    lines.push(`Binary files a/${from} and b/${f.filename} differ`);
  }
  return lines.join("\n") + "\n";
}
