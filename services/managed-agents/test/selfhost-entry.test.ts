import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { moveAtStart } from "../src/selfhost/entry.js";

const KEY = "selfhost-test-key";
const call = (method: string, path: string) =>
  SELF.fetch(`https://gateway.test${path}`, { method, headers: { authorization: `Bearer ${KEY}` } });

describe("self-hosted gateway: GitHub on the dashboard", () => {
  it("has no GitHub App to hand out", async () => {
    const account = (env as unknown as { ACCOUNTS: DurableObjectNamespace }).ACCOUNTS.getByName("org_selfhost") as unknown as {
      getGitHubApp(): Promise<unknown>;
    };
    expect(await account.getGitHubApp()).toBeNull();
  });

  it("answers GET /v1/github as not connected", async () => {
    const res = await call("GET", "/v1/github");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connections: [], app: null });
  });

  it("refuses connect with github_app_not_configured", async () => {
    const res = await call("POST", "/v1/github/connect");
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).toContain("github_app_not_configured");
  });

  it("answers the Connections page's other reads as empty", async () => {
    for (const path of ["/v1/connections", "/v1/agents"]) {
      const res = await call("GET", path);
      expect(res.status, path).toBe(200);
    }
  });

  it("still answers other hosted routes 404", async () => {
    expect((await call("GET", "/v1/sessions")).status).toBe(404);
    expect((await call("POST", "/v1/github")).status).toBe(404);
  });
});

// The one place an upgrade can strand an install's settings and secrets (design 029), and no operator route reaches it.
describe("self-hosted gateway: an install from before the rule's name", () => {
  it("moves its organization's Computer under machine:<organization> at start, a turn counted as running or not, and once", async () => {
    const org = "org_before_rule";
    const computers = (env as unknown as { COMPUTERS: DurableObjectNamespace }).COMPUTERS;
    const inside = <T,>(name: string, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(computers.getByName(name), fn as never) as Promise<T>;
    await inside(org, (instance, state) => {
      instance.bind(org);
      state.storage.sql.exec("INSERT INTO settings (key, value) VALUES ('kept', 'yes')");
      state.storage.sql.exec("INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, status, created_at, updated_at) VALUES ('k1', 's1', 'T1', 'C1', '1.0', 't', 'busy', 1, 2)");
    });
    const install = { ...env, BLUE_ACCOUNT_ID: org } as never;

    expect(await moveAtStart(install)).toBe("moved");
    expect(await inside(`machine:${org}`, (instance) => [instance.setting("accountId"), instance.setting("kept"), instance.move.movedTo])).toEqual([org, "yes", null]);
    expect(await inside(org, (instance) => instance.move.movedTo)).toBe(`machine:${org}`);

    // The next start has nothing to move, and the old copy stays for its week.
    expect(await moveAtStart(install)).toBe("nothing");
    expect(await inside(org, (instance) => instance.setting("kept"))).toBe("yes");

    // A new install has nothing to move either.
    expect(await moveAtStart({ ...env, BLUE_ACCOUNT_ID: "org_new_install" } as never)).toBe("nothing");
    expect(await inside("machine:org_new_install", (instance) => instance.move.movedTo)).toBeNull();
  });
  it("a move that fails once the old object froze is taken back, or fails the start; the next start moves", async () => {
    const computers = (env as unknown as { COMPUTERS: DurableObjectNamespace }).COMPUTERS;
    const inside = <T,>(name: string, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(computers.getByName(name), fn as never) as Promise<T>;
    const seed = (org: string) =>
      inside(org, (instance, state) => {
        instance.bind(org);
        state.storage.sql.exec("INSERT INTO settings (key, value) VALUES ('kept', 'yes')");
      });
    // A page that cannot be written on the new object: the copy fails after the freeze, at this start and any other.
    const breakPages = (org: string) => inside(`machine:${org}`, (_instance, state) => void state.storage.sql.exec("CREATE TRIGGER page_fails BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'page failed'); END"));
    const status = (name: string) => (computers.getByName(name) as any).moveStatus();

    const org = "org_start_fails";
    await seed(org);
    const install = { ...env, BLUE_ACCOUNT_ID: org } as never;
    await breakPages(org);
    expect(await moveAtStart(install)).toBe("back");
    expect(await status(org)).toMatchObject({ movedTo: null });
    expect(await status(`machine:${org}`)).toMatchObject({ movedTo: org, arrivingFrom: null });
    expect(await inside(org, (instance) => instance.setting("kept"))).toBe("yes");
    // The next start, with the fault gone, moves.
    await inside(`machine:${org}`, (_instance, state) => void state.storage.sql.exec("DROP TRIGGER page_fails"));
    expect(await moveAtStart(install)).toBe("moved");
    expect(await inside(`machine:${org}`, (instance) => [instance.setting("kept"), instance.move.movedTo])).toEqual(["yes", null]);

    // Not taken back either (the old object refuses its thaw): the start fails, and says neither name serves.
    const stuck = "org_start_stuck";
    await seed(stuck);
    await breakPages(stuck);
    await inside(stuck, (_instance, state) => void state.storage.sql.exec("INSERT INTO _move (key, value) VALUES ('emptiedAt', '1')"));
    const failed = await moveAtStart({ ...env, BLUE_ACCOUNT_ID: stuck } as never).then(() => "", (error) => String(error));
    expect(failed).toContain("could not be taken back");
    expect(await status(stuck)).toMatchObject({ movedTo: `machine:${stuck}` });
    expect(await status(`machine:${stuck}`)).toMatchObject({ arrivingFrom: stuck });
    // The next start (a new process: both objects built again) finds the take-back begun and finishes it; the one after moves.
    await inside(stuck, (_instance, state) => void state.storage.sql.exec("DELETE FROM _move WHERE key = 'emptiedAt'"));
    await inside(`machine:${stuck}`, async (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER page_fails");
      await state.storage.sync();
      state.abort("restarted");
    }).catch(() => undefined);
    expect(await moveAtStart({ ...env, BLUE_ACCOUNT_ID: stuck } as never)).toBe("back");
    expect(await status(stuck)).toMatchObject({ movedTo: null });
    expect(await moveAtStart({ ...env, BLUE_ACCOUNT_ID: stuck } as never)).toBe("moved");
    expect(await inside(`machine:${stuck}`, (instance) => instance.setting("kept"))).toBe("yes");
  });
});
