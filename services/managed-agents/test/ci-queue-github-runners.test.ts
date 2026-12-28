// Work 168 PR 4: the runner group the CI queue mints into (src/actors/ci-queue/github-runners.ts).
// No runner goes into a group that allows public repositories: not `opencomputer`, not the
// Default group it falls back to.

import { afterEach, describe, expect, it, vi } from "vitest";

import { GitHubCiApi, PublicRunnerGroupError } from "../src/actors/ci-queue/github-runners.js";

const LIST = "https://api.github.com/orgs/acme/actions/runner-groups?per_page=100&page=1";
const CREATE = "https://api.github.com/orgs/acme/actions/runner-groups";
const DEFAULT = "https://api.github.com/orgs/acme/actions/runner-groups/1";

function api() {
  const cache = new Map<string, string>();
  const warn = vi.fn();
  const gh = new GitHubCiApi({
    mint: async () => ({ outcome: "minted", token: "t" }),
    cached: (k) => cache.get(k),
    cache: (k, v) => void cache.set(k, v),
    now: () => 1_000,
    warn,
  });
  return { gh, cache, warn };
}

function github(routes: Record<string, () => Response>) {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(url)}`;
    const answer = routes[key];
    if (!answer) throw new Error(`unexpected ${key}`);
    return answer();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("GitHubCiApi.groupId", () => {
  it("creates the opencomputer group with public repositories off, and uses it", async () => {
    const fetchMock = github({
      [`GET ${LIST}`]: () => Response.json({ total_count: 1, runner_groups: [{ id: 1, name: "Default", allows_public_repositories: true }] }),
      [`POST ${CREATE}`]: () => Response.json({ id: 9, name: "opencomputer", visibility: "all", allows_public_repositories: false }, { status: 201 }),
    });
    const { gh, cache } = api();
    await expect(gh.groupId("t", "acme")).resolves.toBe(9);
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]!.body))).toMatchObject({ allows_public_repositories: false });
    expect(cache.get("runnerGroup:acme")).toBe("9:1000");
  });

  it("refuses an opencomputer group an admin set to allow public repositories", async () => {
    github({
      [`GET ${LIST}`]: () => Response.json({ total_count: 1, runner_groups: [{ id: 9, name: "opencomputer", allows_public_repositories: true }] }),
    });
    const { gh, cache, warn } = api();
    await expect(gh.groupId("t", "acme")).rejects.toBeInstanceOf(PublicRunnerGroupError);
    expect(cache.size).toBe(0);
    expect(warn).toHaveBeenCalledWith("ci.runner_group_public", expect.objectContaining({ group: "opencomputer" }));
  });

  it("falls back to the Default group only when it does not allow public repositories", async () => {
    github({
      [`GET ${LIST}`]: () => Response.json({ total_count: 0, runner_groups: [] }),
      [`POST ${CREATE}`]: () => new Response("{}", { status: 403 }),
      [`GET ${DEFAULT}`]: () => Response.json({ id: 1, name: "Default", visibility: "all", allows_public_repositories: false }),
    });
    await expect(api().gh.groupId("t", "acme")).resolves.toBe(1);
  });

  it("refuses the Default group fallback when it allows public repositories: no JIT runner is minted", async () => {
    const fetchMock = github({
      [`GET ${LIST}`]: () => Response.json({ total_count: 0, runner_groups: [] }),
      [`POST ${CREATE}`]: () => new Response("{}", { status: 422 }),
      [`GET ${DEFAULT}`]: () => Response.json({ id: 1, name: "Default", visibility: "all", allows_public_repositories: true }),
    });
    const { gh, cache } = api();
    await expect(gh.jitRunner({ org: "acme", installationId: "ghi_1", name: "oc-job-1", labels: ["opencomputer"] })).rejects.toBeInstanceOf(PublicRunnerGroupError);
    expect(cache.size).toBe(0);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("generate-jitconfig"))).toBe(false);
  });
});
