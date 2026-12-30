import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { DEPLOYMENT_REGIONS } from "../src/protocol.js";
import {
  madeIn,
  besideHosts, besideHostsById,
  hostPlacement,
  modalRegion,
  parseDeploymentRegion,
  parseLocationHint,
  regionHeaders,
  regionPlacement,
} from "../src/deployment-region.js";

describe("deployment region (work 057)", () => {
  it("accepts Modal's regions, treats absence as the default, and rejects anything else", () => {
    for (const region of DEPLOYMENT_REGIONS) {
      expect(parseDeploymentRegion(region)).toBe(region);
    }
    expect(parseDeploymentRegion(undefined)).toBeUndefined();
    expect(parseDeploymentRegion(null)).toBeUndefined();
    expect(parseDeploymentRegion("AU")).toBeNull();
    expect(parseDeploymentRegion("us-east-1")).toBeNull();
    expect(parseDeploymentRegion("ap-southeast-2")).toBeNull();
    expect(parseDeploymentRegion("toString")).toBeNull();
    expect(parseDeploymentRegion(1)).toBeNull();
  });

  it("passes the region to Modal as is and maps it to the nearest location hint", () => {
    expect(modalRegion("au")).toBe("au");
    expect(modalRegion("eu-west")).toBe("eu-west");
    expect(regionPlacement("au")).toEqual({ locationHint: "oc" });
    expect(regionHeaders("au")).toEqual({ "x-opencomputer-location-hint": "oc" });
    expect(regionPlacement("us-west")).toEqual({ locationHint: "wnam" });
    expect(regionPlacement("us")).toEqual({ locationHint: "enam" });
    expect(regionPlacement("uk")).toEqual({ locationHint: "weur" });
    expect(regionPlacement("jp")).toEqual({ locationHint: "apac" });
    expect(regionPlacement("sa")).toEqual({ locationHint: "sam" });
    expect(regionPlacement("af")).toEqual({ locationHint: "afr" });
    expect(regionPlacement("me")).toEqual({ locationHint: "me" });
  });

  it("places nothing without a region", () => {
    expect(modalRegion(undefined)).toBeUndefined();
    expect(regionPlacement(undefined)).toBeUndefined();
    expect(regionHeaders(undefined)).toEqual({});
  });

  it("reads back only hints a region maps to", () => {
    expect(parseLocationHint("oc")).toBe("oc");
    expect(parseLocationHint("weur")).toBe("weur");
    expect(parseLocationHint("mars")).toBeUndefined();
    expect(parseLocationHint(null)).toBeUndefined();
  });
});

describe("session objects beside the hosts (design 029, S4)", () => {
  const service = fileURLToPath(new URL("..", import.meta.url).href);
  const region = (file: string) => /"AZURE_COMPUTER_REGION":\s*"([^"]+)"/.exec(readFileSync(join(service, file), "utf8"))?.[1];

  it("places a new object in the hosts' region, and nowhere when that is unset or unknown", () => {
    expect(hostPlacement({ AZURE_COMPUTER_REGION: "eastus" })).toEqual({ locationHint: "enam" });
    expect(hostPlacement({ AZURE_COMPUTER_REGION: "westeurope" })).toEqual({ locationHint: "weur" });
    expect(hostPlacement({})).toBeUndefined();
    expect(hostPlacement({ AZURE_COMPUTER_REGION: "" })).toBeUndefined();
    expect(hostPlacement({ AZURE_COMPUTER_REGION: "toString" })).toBeUndefined();
  });

  it("every Worker that can be first to reach a Computer or a Live is told the region the platform creates computers in", () => {
    const platform = region("wrangler.platform.jsonc");
    expect(platform).toBeTruthy();
    expect(hostPlacement({ AZURE_COMPUTER_REGION: platform })).toBeDefined();
    // Self-hosted: the operator's hosts are wherever they are, so no region and no hint.
    const configs = readdirSync(service).filter((file) => /^wrangler\..*jsonc$/.test(file) && !/-test\.jsonc$|selfhost/.test(file));
    const binders = configs.filter((file) => /"name":\s*"(COMPUTERS|LIVE)"/.test(readFileSync(join(service, file), "utf8")));
    expect(binders).toEqual(expect.arrayContaining(["wrangler.production.jsonc", "wrangler.live.jsonc", "wrangler.wire.jsonc", "wrangler.previews.jsonc"]));
    for (const file of binders.filter((file) => file !== "wrangler.jsonc")) expect([file, region(file)]).toEqual([file, platform]);
  });

  const TRANSPORT = "src/actors/relocate-transport.ts";
  const LOG = "src/actors/session-log/durable-object.ts";
  const DOOR = "(namespace.getByName(name) as Record<string, (...args: unknown[]) => unknown>)[method]!(...args)";

  it("makes no stub of a Computer or a Live except through besideHosts, nor of a thread writer except through besideHostsById", () => {
    // A stub made by a bare `getByName` places a new object wherever its first caller is, for good.
    const bare: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts") && !path.endsWith("src/deployment-region.ts") && !path.endsWith("src/object-moved.ts")) {
          const file = path.slice(service.length).replace(/^\//, "");
          readFileSync(path, "utf8").split("\n").forEach((whole, index) => {
            // The move's door is the one bare named read: this one expression, in the transport, and no other line of it.
            const line = file === TRANSPORT ? whole.replace(DOOR, "") : whole;
            // A call, not the declaration of a binding's shape (`getByName(name: string)`).
            if (/\bgetByName\((?!\w+: )/.test(line) && /COMPUTERS|LIVE\b|THREAD_WRITERS|computers|namespace\.getByName/.test(line) && !/timedStub\(/.test(line)) bare.push(`${path.slice(service.length)}:${index + 1}`);
            // The binding under another name (`const objects = env.COMPUTERS;`) would hide such a call from the line above:
            // a binding is read only to hand it to besideHosts, or to ask whether the deployment has it.
            const read = line.replace(/besideHostsById\(env\.THREAD_WRITERS\b|env\.THREAD_WRITERS\.newUniqueId\(\)/g, "").replace(/besideHosts\((this\.)?env\.(COMPUTERS|LIVE)\b/g, "").replace(/!env\.(COMPUTERS|LIVE|THREAD_WRITERS)\b/g, "").replace(/\benv\.(COMPUTERS|LIVE|THREAD_WRITERS)(?=\s*(\?[^.]|&&|\)|$))/g, "");
            if (/\benv\.(COMPUTERS|LIVE|THREAD_WRITERS)\b/.test(read)) bare.push(`${path.slice(service.length)}:${index + 1} (the binding, read)`);
          });
        }
      }
    };
    walk(join(service, "src"));
    expect(bare).toEqual([]);
  });

  it("reaches no SessionLog except through a stub that follows a move", () => {
    // A bare `SESSION_LOG.getByName` would keep calling an object that gave its rows away (object-moved.ts).
    const bare: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts")) {
          const file = path.slice(service.length).replace(/^\//, "");
          // The log hands its own binding to the mover's transport, for a copy to ask its source by id, and nothing else does (move-transport.test.ts).
          const mover = file === LOG ? /\bmovePort\(this\.env\.SESSION_LOG\b/g : null;
          readFileSync(path, "utf8").split("\n").forEach((whole, index) => {
            const line = mover ? whole.replace(mover, "") : whole;
            if (/\benv\.SESSION_LOG\b/.test(line.replace(/followingIn\("log", (this\.)?env\.SESSION_LOG\b/g, ""))) bare.push(`${path.slice(service.length)}:${index + 1}`);
          });
        }
      }
    };
    walk(join(service, "src"));
    expect(bare).toEqual([]);
  });

  it("gives the hint at each call and makes the plain call without one", () => {
    const getByName = vi.fn((name: string, _options?: unknown) => name);
    expect(besideHosts({ getByName }, "org_1", { AZURE_COMPUTER_REGION: "eastus" })).toBe("org_1");
    expect(getByName).toHaveBeenLastCalledWith("org_1", { locationHint: "enam" });
    besideHosts({ getByName }, "org_1", {});
    expect(getByName).toHaveBeenLastCalledWith("org_1");
    // By id, as a thread's writer is reached.
    const get = vi.fn((id: unknown, _options?: unknown) => id);
    const byId = { idFromString: (id: string) => ({ id }) as unknown as DurableObjectId, get };
    besideHostsById(byId, "ab", { AZURE_COMPUTER_REGION: "eastus" });
    expect(get).toHaveBeenLastCalledWith({ id: "ab" }, { locationHint: "enam" });
    besideHostsById(byId, "ab", {});
    expect(get).toHaveBeenLastCalledWith({ id: "ab" });
  });
});

describe("an object made in a wanted city (design 029, S6)", () => {
  const cities = (...answers: (string | null | Promise<string>)[]) => {
    let n = 0;
    return () => {
      const i = n++;
      return { id: String(i), city: async () => (i < answers.length ? answers[i]! : "EWR") };
    };
  };
  const never = new Promise<string>(() => {});

  it("keeps the one that answers from there, without waiting for the rest", async () => {
    expect(await madeIn("IAD", cities("EWR", never, "IAD"))).toEqual({ id: "2", city: "IAD", made: 8 });
  });

  it("keeps the first that answered when none is there, also when others never answer", async () => {
    expect(await madeIn("IAD", cities("ORD"))).toMatchObject({ id: "0", city: "ORD" });
    vi.useFakeTimers();
    const kept = madeIn("IAD", cities(never, "ORD"));
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    expect(await kept).toMatchObject({ id: "1", city: "ORD" });
  });

  it("names one and reaches none where no city is wanted, and throws when none answered", async () => {
    const city = vi.fn(async () => "IAD");
    expect(await madeIn(null, () => ({ id: "a", city }))).toEqual({ id: "a", city: null, made: 1 });
    expect(city).not.toHaveBeenCalled();
    await expect(madeIn("IAD", () => ({ id: "a", city: () => Promise.reject(new Error("away")) }))).rejects.toThrow("no object answered");
  });
});
