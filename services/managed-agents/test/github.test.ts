import { generateKeyPairSync, verify as nodeVerify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AGENT_GITHUB_PERMISSIONS,
  CI_RUNNER_GROUP,
  deleteGitHubRunner,
  ensureGitHubRunnerGroup,
  exchangeGitHubUserCode,
  generateGitHubJitConfig,
  GITHUB_PERMISSION_KEYS,
  mintGitHubRunnerToken,
  permissionsWithin,
  getGitHubInstallation,
  getGitHubUserInstallation,
  listGitHubInstallationRepositories,
  listGitHubUserInstallations,
  waitForGitHubUserInstallation,
  gitHubAppJwt,
  importGitHubAppKey,
  mintGitHubInstallationToken,
  parseGitHubPermissions,
  parseGitHubRepositoryCursor,
  revokeInstallationToken,
} from "../src/edge/github.js";

afterEach(() => vi.unstubAllGlobals());

describe("GitHub App credentials", () => {
  it("exchanges the one-time installation authorization code", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({ access_token: "temporary-user-token" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      exchangeGitHubUserCode({
        clientId: "client-id",
        clientSecret: "client-secret",
        code: "one-time-code",
      }),
    ).resolves.toBe("temporary-user-token");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://github.com/login/oauth/access_token");
    expect(String(init.body)).toBe(
      "client_id=client-id&client_secret=client-secret&code=one-time-code",
    );
  });

  it("validates and canonicalizes the supported permission subset", () => {
    expect(
      parseGitHubPermissions({ pull_requests: "write", contents: "read" }),
    ).toEqual({ contents: "read", pull_requests: "write" });
    expect(parseGitHubPermissions({})).toBeNull();
    expect(parseGitHubPermissions({ metadata: "write" })).toBeNull();
    expect(parseGitHubPermissions({ administration: "read" })).toBeNull();
  });

  it("imports GitHub's PKCS#1 key and signs an RS256 App JWT", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const jwt = await gitHubAppJwt(4242, await importGitHubAppKey(pem));
    const [header, payload, signature] = jwt.split(".");
    const claims = JSON.parse(
      Buffer.from(payload!, "base64url").toString(),
    ) as { iss: string; iat: number; exp: number };

    expect(claims.iss).toBe("4242");
    expect(claims.exp - claims.iat).toBe(600);
    expect(
      nodeVerify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });

  it("mints for the complete installation repository grant", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json(
        { token: "opaque-token", expires_at: "2026-09-11T20:00:00Z" },
        { status: 201 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      mintGitHubInstallationToken({
        appJwt: "app-jwt",
        installationId: 123,
        permissions: { contents: "write", pull_requests: "write" },
      }),
    ).resolves.toEqual({
      token: "opaque-token",
      expiresAt: "2026-09-11T20:00:00Z",
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      permissions: { contents: "write", pull_requests: "write" },
    });
    expect(String(init.body)).not.toMatch(/repositories|repository_ids/);
  });

  it("says which repositories a narrowed token is for, by the ids GitHub gave", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      Response.json(
        { token: "opaque-token", expires_at: "2026-09-11T20:00:00Z", repositories: [{ id: 101, full_name: "acme/api", private: true }] },
        { status: 201 },
      ),
    ));
    await expect(
      mintGitHubInstallationToken({ appJwt: "app-jwt", installationId: 123, permissions: { contents: "read" }, repositories: ["api"] }),
    ).resolves.toMatchObject({ repositories: [{ id: 101, fullName: "acme/api" }] });
  });

  it("narrows by id, and never asks with an empty list, which GitHub reads as every repository", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ token: "t", expires_at: "2026-09-11T20:00:00Z", repositories: [{ id: 101, full_name: "acme/api" }] }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const mint = (repositoryIds: number[]) => mintGitHubInstallationToken({ appJwt: "app-jwt", installationId: 123, permissions: { contents: "read" }, repositoryIds });
    await expect(mint([])).rejects.toThrow(/at least one/);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(mint([101])).resolves.toMatchObject({ repositories: [{ id: 101, fullName: "acme/api" }] });
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ permissions: { contents: "read" }, repository_ids: [101] });
  });

  it("reads the repository selection owned by a GitHub installation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        id: 123,
        app_id: 4242,
        account: { id: 99, login: "octo-org", type: "Organization" },
        repository_selection: "selected",
        suspended_at: null,
        permissions: { contents: "write", metadata: "read", odd: 3 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getGitHubInstallation("app-jwt", 123)).resolves.toEqual({
      installationId: 123,
      appId: 4242,
      accountId: 99,
      accountLogin: "octo-org",
      accountType: "Organization",
      repositorySelection: "selected",
      suspended: false,
      permissions: { contents: "write", metadata: "read" },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/app/installations/123",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer app-jwt" }),
      }),
    );
  });

  it("verifies installation ownership with the authorizing user token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        id: 123,
        app_id: 4242,
        account: { id: 99, login: "octo-org", type: "Organization" },
        repository_selection: "all",
        suspended_at: null,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      getGitHubUserInstallation("temporary-user-token", 123),
    ).resolves.toMatchObject({
      installationId: 123,
      appId: 4242,
      accountLogin: "octo-org",
      repositorySelection: "all",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/user/installations/123",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer temporary-user-token",
        }),
      }),
    );
  });

  it("discovers existing installations from the App user authorization", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        total_count: 1,
        installations: [
          {
            id: 321,
            app_id: 4242,
            account: { id: 99, login: "octo-org", type: "Organization" },
            repository_selection: "selected",
            suspended_at: null,
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      listGitHubUserInstallations("temporary-user-token"),
    ).resolves.toMatchObject([
      {
        installationId: 321,
        appId: 4242,
        accountLogin: "octo-org",
        repositorySelection: "selected",
      },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/user/installations?per_page=100",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer temporary-user-token",
        }),
      }),
    );
  });

  it("waits for a new installation to become visible to its authorizing user", async () => {
    const installation = {
      id: 321,
      app_id: 4242,
      account: { id: 99, login: "octo-org", type: "Organization" },
      repository_selection: "selected",
      suspended_at: null,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ total_count: 0, installations: [] }),
      )
      .mockResolvedValueOnce(
        Response.json({ total_count: 1, installations: [installation] }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      waitForGitHubUserInstallation("temporary-user-token", 321, {
        attempts: 2,
        initialDelayMs: 0,
      }),
    ).resolves.toMatchObject({
      installationId: 321,
      accountLogin: "octo-org",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("GitHub installation repositories", () => {
  it("reads one page of the installation grant with the caller's token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        total_count: 2,
        repository_selection: "selected",
        repositories: [
          {
            id: 1,
            full_name: "octo-org/service",
            private: true,
            default_branch: "main",
            archived: false,
            permissions: { push: true },
          },
          {
            id: 2,
            full_name: "octo-org/docs",
            private: false,
            default_branch: "trunk",
            archived: true,
          },
          { full_name: "octo-org/malformed-without-id" },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      listGitHubInstallationRepositories({ token: "metadata-token", page: 1, perPage: 100 }),
    ).resolves.toEqual({
      repositories: [
        { id: 1, fullName: "octo-org/service", private: true, defaultBranch: "main", archived: false },
        { id: 2, fullName: "octo-org/docs", private: false, defaultBranch: "trunk", archived: true },
      ],
      nextCursor: null,
    });
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(
      "https://api.github.com/installation/repositories?per_page=100&page=1",
    );
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer metadata-token");
  });

  it("adds description, language and last push only when asked for details", async () => {
    const repository = {
      id: 1,
      full_name: "octo-org/service",
      private: true,
      default_branch: "main",
      archived: false,
      description: "The service",
      language: "Go",
      pushed_at: "2026-10-12T09:00:00Z",
    };
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({ total_count: 1, repositories: [repository] }))));
    const plain = await listGitHubInstallationRepositories({ token: "t", page: 1, perPage: 100 });
    expect(plain.repositories[0]).toEqual({ id: 1, fullName: "octo-org/service", private: true, defaultBranch: "main", archived: false });
    const detailed = await listGitHubInstallationRepositories({ token: "t", page: 1, perPage: 100, details: true });
    expect(detailed.repositories[0]).toMatchObject({ description: "The service", language: "Go", pushedAt: "2026-10-12T09:00:00Z" });
  });

  it("pages past one hundred by GitHub's page number and caps the page size", async () => {
    const fetchMock = vi.fn().mockImplementation((url: URL) =>
      Promise.resolve(
        Response.json({
          total_count: 150,
          repositories: Array.from({ length: url.searchParams.get("page") === "1" ? 100 : 50 }, (_, index) => ({
            id: index + 1 + (url.searchParams.get("page") === "1" ? 0 : 100),
            full_name: `octo-org/repo-${String(index)}`,
            private: true,
            default_branch: "main",
            archived: false,
          })),
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = await listGitHubInstallationRepositories({ token: "t", page: 1, perPage: 500 });
    expect(first.repositories).toHaveLength(100);
    expect(first.nextCursor).toBe("2");
    expect(String(fetchMock.mock.calls[0]![0])).toContain("per_page=100&page=1");

    const second = await listGitHubInstallationRepositories({
      token: "t",
      page: parseGitHubRepositoryCursor(first.nextCursor)!,
      perPage: 100,
    });
    expect(second.repositories).toHaveLength(50);
    expect(second.repositories[0]!.id).toBe(101);
    expect(second.nextCursor).toBeNull();
  });

  it("refuses a cursor the listing did not issue", () => {
    expect(parseGitHubRepositoryCursor(null)).toBe(1);
    expect(parseGitHubRepositoryCursor("")).toBe(1);
    expect(parseGitHubRepositoryCursor("7")).toBe(7);
    expect(parseGitHubRepositoryCursor("0")).toBeNull();
    expect(parseGitHubRepositoryCursor("-1")).toBeNull();
    expect(parseGitHubRepositoryCursor("page:2")).toBeNull();
    expect(parseGitHubRepositoryCursor("1234567")).toBeNull();
  });

  it("reports GitHub failures as unavailable, retryable only for server errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("bad gateway", { status: 502 })),
    );
    await expect(
      listGitHubInstallationRepositories({ token: "t", page: 1, perPage: 100 }),
    ).rejects.toMatchObject({ code: "github_unavailable", retryable: true });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("revoked", { status: 401 })),
    );
    await expect(
      listGitHubInstallationRepositories({ token: "t", page: 1, perPage: 100 }),
    ).rejects.toMatchObject({ code: "github_unavailable", retryable: false });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connection reset")));
    await expect(
      listGitHubInstallationRepositories({ token: "t", page: 1, perPage: 100 }),
    ).rejects.toMatchObject({ code: "github_unavailable", retryable: true });
  });
});

describe("agent GitHub permissions", () => {
  it("are today's App permissions and never runner or repository administration", () => {
    expect(AGENT_GITHUB_PERMISSIONS).toEqual({
      actions: "write",
      checks: "write",
      contents: "write",
      issues: "write",
      metadata: "read",
      pull_requests: "write",
      workflows: "write",
    });
    expect(AGENT_GITHUB_PERMISSIONS).not.toHaveProperty("organization_self_hosted_runners");
    expect(AGENT_GITHUB_PERMISSIONS).not.toHaveProperty("administration");
    expect(GITHUB_PERMISSION_KEYS.has("organization_self_hosted_runners")).toBe(false);
  });

  it("narrow a ceiling to what the installation grants, at the lower level", () => {
    expect(
      permissionsWithin(AGENT_GITHUB_PERMISSIONS, {
        contents: "write",
        metadata: "read",
        pull_requests: "read",
        issues: "admin",
        organization_self_hosted_runners: "write",
        administration: "write",
      }),
    ).toEqual({
      contents: "write",
      metadata: "read",
      pull_requests: "read",
      issues: "write",
    });
    expect(permissionsWithin({ metadata: "read" }, { metadata: "write" })).toEqual({ metadata: "read" });
    expect(permissionsWithin(AGENT_GITHUB_PERMISSIONS, {})).toEqual({});
  });
});

describe("GitHub self-hosted runners", () => {
  const created = (body: unknown, status = 201) => Response.json(body, { status });

  it("mints the runner token with only runner administration and metadata", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      created({ token: "runner-token", expires_at: "2026-12-11T20:00:00Z" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(mintGitHubRunnerToken({ appJwt: "app-jwt", installationId: 7 })).resolves.toEqual({
      token: "runner-token",
      expiresAt: "2026-12-11T20:00:00Z",
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/app/installations/7/access_tokens");
    expect(JSON.parse(String(init.body))).toEqual({
      permissions: { organization_self_hosted_runners: "write", metadata: "read" },
    });
  });

  it("reports an installation that has not approved runner administration", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 422 })));
    await expect(mintGitHubRunnerToken({ appJwt: "app-jwt", installationId: 7 })).rejects.toMatchObject({
      code: "github_permission_missing",
    });
  });

  it("finds the opencomputer runner group across pages without creating one", async () => {
    const others = Array.from({ length: 100 }, (_, index) => ({ id: index + 2, name: `group-${String(index)}` }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ total_count: 101, runner_groups: others }))
      .mockResolvedValueOnce(Response.json({
        total_count: 101,
        runner_groups: [{ id: 500, name: "opencomputer", visibility: "all", allows_public_repositories: false }],
      }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(ensureGitHubRunnerGroup({ token: "t", org: "octo-org" })).resolves.toEqual({
      id: 500,
      name: CI_RUNNER_GROUP,
      visibility: "all",
      allowsPublicRepositories: false,
    });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.github.com/orgs/octo-org/actions/runner-groups?per_page=100&page=1",
      "https://api.github.com/orgs/octo-org/actions/runner-groups?per_page=100&page=2",
    ]);
  });

  it("creates the runner group for all private repositories when missing", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ total_count: 1, runner_groups: [{ id: 1, name: "Default" }] }))
      .mockResolvedValueOnce(created({ id: 9, name: "opencomputer", visibility: "all", allows_public_repositories: false }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(ensureGitHubRunnerGroup({ token: "t", org: "octo-org" })).resolves.toMatchObject({ id: 9 });
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/orgs/octo-org/actions/runner-groups");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer t");
    expect(JSON.parse(String(init.body))).toEqual({
      name: "opencomputer",
      visibility: "all",
      allows_public_repositories: false,
    });
  });

  it("generates a just-in-time runner configuration in the group", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      created({ runner: { id: 23, name: "oc-job-1", labels: [] }, encoded_jit_config: "c2VjcmV0" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateGitHubJitConfig({
      token: "t",
      org: "octo-org",
      name: "oc-job-1",
      runnerGroupId: 9,
      labels: ["opencomputer"],
    })).resolves.toEqual({ runnerId: 23, name: "oc-job-1", encodedJitConfig: "c2VjcmV0" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/orgs/octo-org/actions/runners/generate-jitconfig");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      name: "oc-job-1",
      runner_group_id: 9,
      labels: ["opencomputer"],
      work_folder: "_work",
    });
  });

  it("refuses a JIT response without a configuration", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(created({ runner: { id: 23 } })));
    await expect(generateGitHubJitConfig({
      token: "t",
      org: "octo-org",
      name: "oc-job-1",
      runnerGroupId: 9,
      labels: ["opencomputer"],
    })).rejects.toMatchObject({ code: "github_unavailable" });
  });

  it("deletes a runner, and reports one GitHub already removed", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("{}", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(deleteGitHubRunner({ token: "t", org: "octo-org", runnerId: 23 })).resolves.toBe(true);
    await expect(deleteGitHubRunner({ token: "t", org: "octo-org", runnerId: 23 })).resolves.toBe(false);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/orgs/octo-org/actions/runners/23");
    expect(init.method).toBe("DELETE");
  });

  it("does not swallow other runner deletion failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 500 })));
    await expect(deleteGitHubRunner({ token: "t", org: "octo-org", runnerId: 23 })).rejects.toMatchObject({
      code: "github_unavailable",
      retryable: true,
    });
  });

  it("ends an installation token, asking once more when GitHub fails or does not answer", async () => {
    const status = (code: number) => () => Promise.resolve(new Response(null, { status: code }));
    const away = () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
    const cases: [answers: (() => Promise<Response>)[], ended: boolean, asked: number][] = [
      [[status(204)], true, 1],
      [[status(401)], true, 1],
      [[status(403)], false, 1],
      [[status(502), status(204)], true, 2],
      [[away, status(401)], true, 2],
      [[away, status(500)], false, 2],
    ];
    for (const [answers, ended, asked] of cases) {
      const fetchMock = vi.fn();
      for (const answer of answers) fetchMock.mockImplementationOnce(answer);
      vi.stubGlobal("fetch", fetchMock);
      expect(await revokeInstallationToken("ghs_x")).toBe(ended);
      expect(fetchMock).toHaveBeenCalledTimes(asked);
      const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
      expect([url, init.method, new Headers(init.headers).get("authorization")]).toEqual(["https://api.github.com/installation/token", "DELETE", "Bearer ghs_x"]);
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });
});
