import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CloudResource, CloudResourceKind, CloudTarget } from "../src/actors/computer/machine/cloud-contract.js";
import { CloudError, type ComputerCloud } from "../src/actors/computer/machine/cloud.js";
import { failureMessage } from "../src/actors/computer/machine/failure.js";
import { ComputerLifecycle, type LifecycleDeps, PARKED_DISKS_KEEP_MS, POLL_MS, backoffMs, readAttempt } from "../src/actors/computer/machine/lifecycle.js";
import { sqlStorage } from "./fixtures/computer-sql.js";

const ORG = "org_test";

/**
 * Resources by kind. A PUT creates one in `Creating`; the next GET moves it
 * to `vmOutcome` (VM) or Succeeded. DELETE marks it Deleting and the next GET
 * finds it gone. Creating a VM from the image creates its (untagged) OS disk.
 */
class FakeCloud implements ComputerCloud {
  resources = new Map<CloudResourceKind, CloudResource>();
  calls: string[] = [];
  /** The resource name prefix of every call after `check`. */
  prefixes: string[] = [];
  vmPuts: Array<{ mode: string; size: string; hostToken?: string; gatewayUrl?: string }> = [];
  vmOutcome: "Succeeded" | "Failed" = "Succeeded";
  /** Placements (`size@zone`) whose VM ends Failed with ZonalAllocationFailed. */
  noCapacity = new Set<string>();
  /** Where every VM PUT asked to be. */
  vmPlacements: string[] = [];
  failNext?: CloudError;
  /** Thrown by every CI disk call (work 168): a platform without them, or a refusal. */
  ciFails?: CloudError;
  missingNames: string[] = [];

  private check(call: string, target?: CloudTarget) {
    this.calls.push(call);
    if (target) this.prefixes.push(target.prefix);
    const failure = this.failNext;
    this.failNext = undefined;
    if (failure) throw failure;
  }

  async missing() {
    return this.missingNames;
  }

  async get(target: CloudTarget, kind: CloudResourceKind, options: { instanceView?: boolean } = {}) {
    this.check(`GET ${kind}${options.instanceView ? "+view" : ""}`, target);
    const resource = this.resources.get(kind);
    if (!resource) return null;
    if (resource.provisioningState === "Deleting") {
      this.resources.delete(kind);
      return null;
    }
    if (resource.provisioningState === "Creating" || resource.provisioningState === "Updating") {
      resource.provisioningState = kind === "vm" ? this.vmOutcome : "Succeeded";
      if (kind === "vm" && this.vmOutcome === "Failed") resource.failure = "the image could not be read";
      if (kind === "vm" && this.noCapacity.has(`${resource.vmSize}@${resource.zone}`)) {
        Object.assign(resource, { provisioningState: "Failed", failure: "We do not have sufficient capacity", failureCode: "ZonalAllocationFailed" });
      }
    }
    return { ...resource };
  }

  private create(kind: CloudResourceKind, extra: Partial<CloudResource> = {}): CloudResource {
    const resource: CloudResource = { provisioningState: "Creating", organization: ORG, ...extra };
    this.resources.set(kind, resource);
    return { ...resource };
  }

  async putDataDisk(target: CloudTarget, spec: { diskGiB: number; zone: string }) {
    this.check("PUT dataDisk", target);
    return this.create("dataDisk", { diskSizeGB: spec.diskGiB, zone: spec.zone });
  }

  async putCiDisk(target: CloudTarget, spec: { diskGiB: number; zone: string }) {
    this.check("PUT ciDisk", target);
    if (this.ciFails) throw this.ciFails;
    return this.create("ciDisk", { diskSizeGB: spec.diskGiB, zone: spec.zone });
  }

  async attachCiDisk(target: CloudTarget) {
    this.check("PATCH vm ciDisk", target);
    if (this.ciFails) throw this.ciFails;
    const vm = this.resources.get("vm")!;
    Object.assign(vm, { dataDiskLuns: [0, 1], provisioningState: "Updating" });
    return { ...vm };
  }

  async putNic(target: CloudTarget) {
    this.check("PUT nic", target);
    return this.create("nic");
  }

  async putVm(
    target: CloudTarget,
    spec: { size: string; zone: string; mode: "create" | "attach"; hostToken?: string; gatewayUrl?: string; ciDisk?: boolean },
  ) {
    this.check(`PUT vm ${spec.mode}`, target);
    this.vmPuts.push(spec);
    this.vmPlacements.push(`${spec.size}@${spec.zone}`);
    const diskZone = this.resources.get("dataDisk")?.zone;
    if (diskZone && diskZone !== spec.zone) throw new CloudError(400, "BadRequest", "the disk and the VM are in different zones");
    const ciZone = this.resources.get("ciDisk")?.zone;
    if (spec.ciDisk && ciZone !== spec.zone) throw new CloudError(400, "BadRequest", "the CI disk is missing or in another zone");
    if (spec.mode === "create") this.resources.set("osDisk", { provisioningState: "Succeeded", organization: null });
    return this.create("vm", { vmSize: spec.size, zone: spec.zone, dataDiskLuns: spec.ciDisk ? [0, 1] : [0] });
  }

  async resizeVm(target: CloudTarget, size: string) {
    this.check("PATCH vm", target);
    const vm = this.resources.get("vm")!;
    Object.assign(vm, { vmSize: size, provisioningState: "Updating" });
    return { ...vm };
  }

  async growDataDisk(target: CloudTarget, diskGiB: number) {
    this.check("PATCH dataDisk", target);
    const disk = this.resources.get("dataDisk")!;
    disk.diskSizeGB = diskGiB;
    return { ...disk };
  }

  async tagOsDisk(target: CloudTarget) {
    this.check("PATCH osDisk tags", target);
    this.resources.get("osDisk")!.organization = ORG;
  }

  async claimTags(target: CloudTarget) {
    this.check("PATCH tags claim", target);
    for (const resource of this.resources.values()) resource.organization = target.organizationId;
  }

  async delete(target: CloudTarget, kind: CloudResourceKind) {
    this.check(`DELETE ${kind}`, target);
    const resource = this.resources.get(kind);
    if (!resource) return false;
    resource.provisioningState = "Deleting";
    return true;
  }
}

let cloud: FakeCloud;
let alarms: number[];
let now: number;
let connected: boolean;
let readyCalls: number;
let missingEdge: string[];
let lifecycle: ComputerLifecycle;
let deps: LifecycleDeps;
let selfManaged: boolean;
let fallbackSizes: string[];

beforeEach(() => {
  fallbackSizes = [];
  cloud = new FakeCloud();
  alarms = [];
  now = 1_000_000;
  connected = false;
  readyCalls = 0;
  missingEdge = [];
  selfManaged = false;
  deps = {
    selfManaged: () => selfManaged,
    sql: sqlStorage(),
    cloud: () => cloud,
    missingConfig: () => missingEdge,
    hostToken: async (org) => `sph_token_for_${org}`,
    gatewayUrl: (org) => `wss://edge.example/v1/computer/host?organizationId=${org}`,
    setAlarm: async (at) => void alarms.push(at),
    hostConnected: () => connected,
    zones: () => ["1", "2", "3"],
    sizes: () => fallbackSizes,
    onReady: () => void (readyCalls += 1),
    now: () => now,
    sshPublicKey: async () => "ssh-rsa AAAA test",
  };
  lifecycle = new ComputerLifecycle(deps);
});

/** Another computer, or (with `sql`) the same one after a restart. */
const another = (sql = sqlStorage()) => new ComputerLifecycle({ ...deps, sql });

const OPTIONS = { size: "Standard_D2as_v7", diskGiB: 128 };

/** Runs alarms until the state settles (or `limit` ticks). */
async function settle(limit = 20) {
  for (let i = 0; i < limit; i += 1) {
    const state = lifecycle.row()?.state;
    if (!state || !["provisioning", "waking", "parking", "deleting", "resizing"].includes(state)) return;
    now += POLL_MS;
    await lifecycle.tick();
  }
}

/** `settle`, then the alarms of a ready computer with work left (the CI disk). */
async function settleAll(limit = 20) {
  await settle(limit);
  for (let i = 0; i < limit && lifecycle.row()?.state === "ready" && lifecycle.row()?.ciDiskPending; i += 1) {
    now += POLL_MS;
    await lifecycle.tick();
  }
}

describe("computer lifecycle", () => {
  it("creates disk, NIC and VM in order, then is ready; the public view names no cloud", async () => {
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 202 });
    expect(lifecycle.view()).toMatchObject({ state: "provisioning", connected: false, vcpus: 2, memoryGiB: 8, diskGiB: 128, lastError: null });
    await settle();
    expect(lifecycle.row()?.state).toBe("ready");
    expect(readyCalls).toBe(1);
    expect(cloud.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT dataDisk", "PUT nic", "PUT vm create"]);
    expect(cloud.vmPuts[0]).toMatchObject({
      hostToken: `sph_token_for_${ORG}`,
      gatewayUrl: `wss://edge.example/v1/computer/host?organizationId=${ORG}`,
    });
    // The OS disk the VM PUT created is tagged for the organization.
    expect(cloud.calls).toContain("PATCH osDisk tags");
    const view = lifecycle.view()!;
    expect(Object.keys(view).sort()).toEqual(["connected", "createdAt", "diskGiB", "lastError", "memoryGiB", "state", "updatedAt", "vcpus"]);
    expect(JSON.stringify(view)).not.toMatch(/azure|eastus|Standard_|oc-org/i);
  });

  it("is idempotent: a second create neither duplicates nor re-PUTs", async () => {
    await lifecycle.create(ORG, OPTIONS);
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 200 });
    await settle();
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 200 });
    // Provisioning again over existing resources only looks: no PUT.
    cloud.calls = [];
    deps.sql.exec("UPDATE computer SET state = 'provisioning'");
    await settle();
    expect(lifecycle.row()?.state).toBe("ready");
    expect(cloud.calls.filter((c) => c.startsWith("PUT"))).toEqual([]);
    expect(cloud.vmPuts).toHaveLength(1);
  });

  it("refuses to create without configuration, naming what is missing", async () => {
    missingEdge = ["COMPUTER_HOST_TOKEN_KEY"];
    cloud.missingNames = ["AZURE_COMPUTER_SUBNET_ID"];
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({
      status: 503,
      error: "computers are not configured: missing COMPUTER_HOST_TOKEN_KEY, AZURE_COMPUTER_SUBNET_ID",
    });
    expect(lifecycle.row()).toBeUndefined();
  });

  it("retries transient errors with backoff and fails on refusals", async () => {
    await lifecycle.create(ORG, OPTIONS);
    cloud.failNext = new CloudError(429, "TooManyRequests", "throttled");
    await lifecycle.tick();
    expect(lifecycle.row()).toMatchObject({ state: "provisioning", attempts: 1, lastError: "throttled" });
    expect(alarms.at(-1)).toBe(now + backoffMs(1));
    await settle();
    expect(lifecycle.row()?.state).toBe("ready");

    const other = another();
    await other.create(ORG, OPTIONS);
    cloud.resources.clear();
    cloud.failNext = new CloudError(400, "InvalidParameter", "bad request");
    await other.tick();
    expect(other.row()).toMatchObject({ state: "failed", lastError: "bad request" });
    expect(other.view()?.lastError).toBe(failureMessage("internal"));
  });

  // Work 111: the reason is named where the computer fails, stored with the state and logged once.
  describe("why it failed", () => {
    const failed = () => vi.mocked(console.error).mock.calls.map(([line]) => JSON.parse(String(line))).filter((event) => event.event === "computer.failed");
    beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => vi.restoreAllMocks());

    it("internal: the cloud refuses the request", async () => {
      await lifecycle.create(ORG, OPTIONS);
      cloud.failNext = new CloudError(400, "InvalidParameter", "bad request");
      await lifecycle.tick();
      expect(lifecycle.row()).toMatchObject({ state: "failed", failureCode: "internal" });
      expect(failed()).toEqual([{ level: "error", event: "computer.failed", accountId: ORG, code: "internal", from: "provisioning", attempts: 1, message: "bad request" }]);
    });

    it("unavailable: the cloud keeps failing in a way worth retrying", async () => {
      await lifecycle.create(ORG, OPTIONS);
      for (let i = 0; i < 10; i += 1) {
        cloud.failNext = new CloudError(503, "ServiceUnavailable", "try later");
        await lifecycle.tick();
      }
      expect(lifecycle.row()).toMatchObject({ state: "failed", failureCode: "unavailable" });
      expect(lifecycle.view()?.lastError).toBe(failureMessage("unavailable"));
      expect(failed()).toMatchObject([{ code: "unavailable", attempts: 10 }]);
    });

    it("capacity: no placement has room", async () => {
      cloud.noCapacity = new Set(["1", "2", "3"].map((zone) => `Standard_D2as_v7@${zone}`));
      await lifecycle.create(ORG, OPTIONS);
      await settle(60);
      expect(lifecycle.row()).toMatchObject({ state: "failed", failureCode: "capacity" });
      expect(failed()).toMatchObject([{ code: "capacity", from: "provisioning" }]);
    });

    it("capacity: quota refuses something other than the VM", async () => {
      await lifecycle.create(ORG, OPTIONS);
      cloud.failNext = new CloudError(400, "QuotaExceeded", "Operation could not be completed as it results in exceeding approved quota");
      await lifecycle.tick();
      expect(lifecycle.row()).toMatchObject({ state: "failed", failureCode: "capacity" });
    });

    it("inconsistent: a resource is another organization's", async () => {
      cloud.resources.set("dataDisk", { provisioningState: "Succeeded", organization: "org_other" });
      await lifecycle.create(ORG, OPTIONS);
      await lifecycle.tick();
      expect(lifecycle.row()).toMatchObject({ state: "failed", failureCode: "inconsistent" });
      expect(lifecycle.view()?.lastError).toBe(failureMessage("inconsistent"));
    });

    it("not_configured: a setting went missing after the computer was asked for", async () => {
      await lifecycle.create(ORG, OPTIONS);
      cloud.failNext = new CloudError(503, "not_configured", "computers are not configured: missing AZURE_COMPUTER_SUBNET_ID");
      await lifecycle.tick();
      expect(lifecycle.row()).toMatchObject({ state: "failed", failureCode: "not_configured" });
      expect(lifecycle.view()?.lastError).toBe("Computers are not available yet.");
    });

    it("forgets the reason when the computer is asked for again", async () => {
      await lifecycle.create(ORG, OPTIONS);
      cloud.failNext = new CloudError(400, "InvalidParameter", "bad request");
      await lifecycle.tick();
      await lifecycle.create(ORG, OPTIONS);
      expect(lifecycle.row()).toMatchObject({ state: "provisioning", failureCode: null, lastError: null });
      expect(lifecycle.view()?.lastError).toBeNull();
    });

    it("says nothing when the computer was deleted while the step ran", async () => {
      await lifecycle.create(ORG, OPTIONS);
      cloud.failNext = new CloudError(400, "InvalidParameter", "bad request");
      const step = lifecycle.tick();
      deps.sql.exec("UPDATE computer SET state = 'deleting'");
      await step;
      expect(lifecycle.row()).toMatchObject({ state: "deleting", failureCode: null });
      expect(failed()).toEqual([]);
    });

    it("reads the reason of a computer that failed before it was stored, once", async () => {
      const reasons: Array<[lastError: string, code: string]> = [
        ["VM provisioning failed: ZonalAllocationFailed: We do not have sufficient capacity", "capacity"],
        ["Operation could not be completed as it results in exceeding approved Total Regional Cores quota", "capacity"],
        ["computers are not configured: missing AZURE_COMPUTER_SUBNET_ID", "not_configured"],
        ["data disk is tagged for org_other, not org_test", "inconsistent"],
        ["bad request", "internal"],
      ];
      for (const [lastError, code] of reasons) {
        const sql = sqlStorage();
        const before = another(sql);
        await before.create(ORG, OPTIONS);
        sql.exec("UPDATE computer SET state = 'failed', last_error = ?", lastError);
        sql.exec("ALTER TABLE computer DROP COLUMN failure_code");
        expect(another(sql).row()).toMatchObject({ state: "failed", failureCode: code });
      }
      // A computer that is not failed gets none.
      const sql = sqlStorage();
      await another(sql).create(ORG, OPTIONS);
      sql.exec("ALTER TABLE computer DROP COLUMN failure_code");
      expect(another(sql).row()).toMatchObject({ state: "provisioning", failureCode: null });
    });
  });

  it("a failed VM leaves the computer failed; creating again replaces the VM", async () => {
    cloud.vmOutcome = "Failed";
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "failed", failureCode: "internal", lastError: "VM provisioning failed: the image could not be read" });
    expect(lifecycle.view()).toMatchObject({ state: "failed", lastError: failureMessage("internal") });
    cloud.vmOutcome = "Succeeded";
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 202 });
    await settle();
    expect(lifecycle.row()?.state).toBe("ready");
    expect(cloud.calls).toContain("DELETE vm");
    // The OS disk of a first boot that never reached a host is not attached: it is replaced.
    expect(cloud.calls).toContain("DELETE osDisk");
    expect(cloud.vmPuts.map((p) => p.mode)).toEqual(["create", "create"]);
  });

  it("a zone without capacity falls to the next: the empty data disk moves with the VM, and the row keeps the zone", async () => {
    cloud.noCapacity = new Set(["Standard_D2as_v7@1", "Standard_D2as_v7@2"]);
    await lifecycle.create(ORG, OPTIONS);
    await settle(60);
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2as_v7", zone: "3", lastError: null });
    expect(cloud.vmPlacements).toEqual(["Standard_D2as_v7@1", "Standard_D2as_v7@2", "Standard_D2as_v7@3"]);
    expect(cloud.resources.get("dataDisk")).toMatchObject({ zone: "3", provisioningState: "Succeeded" });
    // The NIC is regional: it is kept.
    expect(cloud.calls.filter((call) => call === "PUT nic")).toHaveLength(1);
    expect(cloud.calls.filter((call) => call === "DELETE dataDisk")).toHaveLength(2);

    // Parked and woken, it stays where its disk is.
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await settle();
    await lifecycle.wake();
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", zone: "3" });
    expect(cloud.vmPlacements.at(-1)).toBe("Standard_D2as_v7@3");
  });

  it("falls to the next size once no zone has capacity, and fails with the capacity error when nothing is left", async () => {
    fallbackSizes = ["Standard_D2s_v7"];
    cloud.noCapacity = new Set(["1", "2", "3"].map((zone) => `Standard_D2as_v7@${zone}`));
    await lifecycle.create(ORG, OPTIONS);
    await settle(80);
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2s_v7", zone: "1" });

    const other = another();
    cloud = new FakeCloud();
    cloud.noCapacity = new Set(["Standard_D2as_v7", "Standard_D2s_v7"].flatMap((size) => ["1", "2", "3"].map((zone) => `${size}@${zone}`)));
    await other.create(ORG, OPTIONS);
    for (let i = 0; i < 120 && other.row()?.state === "provisioning"; i += 1) await other.tick();
    expect(cloud.vmPlacements).toHaveLength(6);
    expect(other.row()).toMatchObject({ state: "failed", lastError: "VM provisioning failed: ZonalAllocationFailed: We do not have sufficient capacity" });
    expect(other.view()?.lastError).toBe(failureMessage("capacity"));
    // Asked again, it starts over from every placement.
    cloud.noCapacity.delete("Standard_D2as_v7@2");
    await other.create(ORG, OPTIONS);
    for (let i = 0; i < 120 && other.row()?.state === "provisioning"; i += 1) await other.tick();
    expect(other.row()).toMatchObject({ state: "ready", size: "Standard_D2as_v7", zone: "2" });
  });

  it("a size family out of quota falls back like one out of capacity; another refusal of the same code does not", async () => {
    fallbackSizes = ["Standard_D2s_v7"];
    const put = cloud.putVm.bind(cloud);
    cloud.putVm = async (target, spec) => {
      if (spec.size === "Standard_D2as_v7") {
        throw new CloudError(409, "OperationNotAllowed", "Operation could not be completed as it results in exceeding approved standardDASv7Family Cores quota.");
      }
      return put(target, spec);
    };
    await lifecycle.create(ORG, OPTIONS);
    await settle(80);
    // The quota is the region's: the size's other zones are not tried, and the data disk stays.
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2s_v7", zone: "1" });
    expect(cloud.vmPlacements).toEqual(["Standard_D2s_v7@1"]);
    expect(cloud.calls).not.toContain("DELETE dataDisk");

    const other = another();
    cloud = new FakeCloud();
    cloud.putVm = async () => {
      throw new CloudError(409, "OperationNotAllowed", "the disk is being attached");
    };
    await other.create(ORG, OPTIONS);
    for (let i = 0; i < 6; i += 1) await other.tick();
    expect(other.row()).toMatchObject({ state: "provisioning", size: "Standard_D2as_v7", zone: "1", lastError: "the disk is being attached" });
  });

  it("remembers the size it last ran on and tries it first, so a computer that fell back does not fail first on every wake", async () => {
    fallbackSizes = ["Standard_D2s_v7"];
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2as_v7", preferredSize: "Standard_D2as_v7" });
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await settle();

    cloud.noCapacity = new Set(["Standard_D2as_v7@1"]);
    await lifecycle.wake("Standard_D2as_v7");
    await settle(40);
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2s_v7", zone: "1", preferredSize: "Standard_D2s_v7" });
    expect(readAttempt(lifecycle.row()!)).toEqual({
      asked: "Standard_D2as_v7",
      candidates: [
        { size: "Standard_D2as_v7", zone: "1" },
        { size: "Standard_D2s_v7", zone: "1" },
      ],
      index: 1,
    });

    // The plan still asks for the first size; the computer goes straight to the one that worked.
    await lifecycle.park();
    await settle();
    cloud.vmPlacements = [];
    await lifecycle.wake("Standard_D2as_v7");
    await settle(40);
    expect(cloud.vmPlacements).toEqual(["Standard_D2s_v7@1"]);
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2s_v7" });

    // That size gone too: back to the one asked for.
    await lifecycle.park();
    await settle();
    cloud.noCapacity = new Set(["Standard_D2s_v7@1"]);
    cloud.vmPlacements = [];
    await lifecycle.wake("Standard_D2as_v7");
    await settle(40);
    expect(cloud.vmPlacements).toEqual(["Standard_D2s_v7@1", "Standard_D2as_v7@1"]);
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2as_v7", preferredSize: "Standard_D2as_v7" });
    expect(cloud.calls).not.toContain("DELETE dataDisk");
  });

  it("a plan of another shape overrides the remembered size, on waking and while parking", async () => {
    await lifecycle.create(ORG, { ...OPTIONS, size: "Standard_D8as_v7" });
    await settle();
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await settle();
    await lifecycle.wake("Standard_D2as_v7");
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2as_v7", preferredSize: "Standard_D2as_v7" });

    await lifecycle.park();
    await lifecycle.tick();
    expect(lifecycle.row()?.state).toBe("parking");
    await lifecycle.wake("Standard_D8as_v7");
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D8as_v7", preferredSize: "Standard_D8as_v7" });
  });

  it("a computer from before placements were stored keeps its size first, and one under way then fails on capacity as before", async () => {
    const sql = sqlStorage();
    sql.exec(`CREATE TABLE computer (id INTEGER PRIMARY KEY, organization_id TEXT NOT NULL, state TEXT NOT NULL, size TEXT NOT NULL,
      disk_gib INTEGER NOT NULL, zone TEXT NOT NULL, ssh_public_key TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      wake_after_park INTEGER NOT NULL DEFAULT 0, delete_disk INTEGER NOT NULL DEFAULT 0, os_initialized INTEGER NOT NULL DEFAULT 0,
      replace_failed_vm INTEGER NOT NULL DEFAULT 0, wakes INTEGER NOT NULL DEFAULT 0, resource_prefix TEXT, pool_slot TEXT,
      tags_pending INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
    sql.exec("INSERT INTO computer (id, organization_id, state, size, disk_gib, zone, ssh_public_key, created_at, updated_at) VALUES (1, ?, 'provisioning', 'Standard_D2s_v7', 128, '1', 'k', 0, 0)", ORG);
    fallbackSizes = ["Standard_D2s_v7"];
    const old = another(sql);
    expect(old.row()).toMatchObject({ preferredSize: "Standard_D2s_v7", attempt: null });
    // The backfill runs once: a later start leaves the column alone.
    sql.exec("UPDATE computer SET preferred_size = NULL");
    expect(another(sql).row()?.preferredSize).toBeNull();

    cloud.noCapacity = new Set(["Standard_D2s_v7@1"]);
    for (let i = 0; i < 20 && old.row()?.state === "provisioning"; i += 1) await old.tick();
    expect(old.row()).toMatchObject({ state: "failed", size: "Standard_D2s_v7", zone: "1" });
    expect(cloud.vmPlacements).toEqual(["Standard_D2s_v7@1"]);
  });

  it("a capacity refusal of the VM PUT itself falls back too", async () => {
    await lifecycle.create(ORG, OPTIONS);
    const put = cloud.putVm.bind(cloud);
    let refused = false;
    cloud.putVm = async (target, spec) => {
      if (!refused) {
        refused = true;
        throw new CloudError(409, "SkuNotAvailable", "the requested size is currently not available in zone 1");
      }
      return put(target, spec);
    };
    await settle(40);
    expect(lifecycle.row()).toMatchObject({ state: "ready", zone: "2" });
  });

  it("a refusal for capacity with nowhere left fails at once instead of retrying", async () => {
    let puts = 0;
    cloud.putVm = async () => {
      puts += 1;
      throw new CloudError(409, "SkuNotAvailable", "the requested size is currently not available");
    };
    await lifecycle.create(ORG, OPTIONS);
    await settle(60);
    // One PUT per zone, then failed: not ten attempts on the last.
    expect(puts).toBe(3);
    expect(lifecycle.row()).toMatchObject({ state: "failed", attempts: 0 });
    expect(lifecycle.view()?.lastError).toBe(failureMessage("capacity"));
  });

  it("an instance view that cannot be read is asked for again: the reason decides the fallback", async () => {
    cloud.noCapacity = new Set(["Standard_D2as_v7@1"]);
    const get = cloud.get.bind(cloud);
    let throttled = 0;
    cloud.get = async (target, kind, options = {}) => {
      if (options.instanceView && throttled < 2) {
        throttled += 1;
        throw new CloudError(429, "TooManyRequests", "throttled");
      }
      return get(target, kind, options);
    };
    await lifecycle.create(ORG, OPTIONS);
    await settle(60);
    expect(throttled).toBe(2);
    expect(lifecycle.row()).toMatchObject({ state: "ready", zone: "2" });
  });

  it("a computer deleted and created again boots a new OS disk, and keeps its zone only while its data disk is kept", async () => {
    fallbackSizes = ["Standard_D2as_v7", "Standard_D2s_v7"];
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    lifecycle.noteHostSeen();
    await lifecycle.delete();
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "deleted", dataUsed: 1 });

    // The data disk was kept: no other zone, and the OS disk a failed first try leaves is not attached.
    cloud.noCapacity = new Set(["Standard_D2as_v7@1"]);
    cloud.vmPuts = [];
    await lifecycle.create(ORG, OPTIONS);
    await settle(60);
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2s_v7", zone: "1" });
    expect(cloud.vmPuts.map((put) => put.mode)).toEqual(["create", "create"]);
    expect(cloud.vmPuts.at(-1)?.hostToken).toBe(`sph_token_for_${ORG}`);
    expect(cloud.calls).not.toContain("DELETE dataDisk");

    // Deleted with its data: created again, it may go to another zone.
    lifecycle.noteHostSeen();
    await lifecycle.delete({ deleteDisk: true });
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "deleted", dataUsed: 0 });
    cloud.noCapacity = new Set(["Standard_D2as_v7@1", "Standard_D2s_v7@1"]);
    await lifecycle.create(ORG, OPTIONS);
    await settle(60);
    expect(lifecycle.row()).toMatchObject({ state: "ready", zone: "2" });
  });

  it("a size taken out of the settings is no longer tried first", async () => {
    fallbackSizes = ["Standard_D2as_v7", "Standard_D2s_v7"];
    cloud.noCapacity = new Set(["1", "2", "3"].map((zone) => `Standard_D2as_v7@${zone}`));
    await lifecycle.create(ORG, OPTIONS);
    await settle(80);
    lifecycle.noteHostSeen();
    expect(lifecycle.row()).toMatchObject({ state: "ready", preferredSize: "Standard_D2s_v7" });
    await lifecycle.park();
    await settle();
    fallbackSizes = ["Standard_D2as_v7"];
    cloud.noCapacity = new Set();
    cloud.vmPlacements = [];
    await lifecycle.wake("Standard_D2as_v7");
    await settle();
    expect(cloud.vmPlacements).toEqual(["Standard_D2as_v7@1"]);
  });

  it("a wake keeps its zone: with no capacity there it changes size, or fails saying so, and never touches the data disk", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await settle();
    cloud.noCapacity = new Set(["Standard_D2as_v7@1"]);
    await lifecycle.wake();
    await settle(40);
    expect(lifecycle.row()).toMatchObject({ state: "failed", zone: "1" });
    expect(lifecycle.view()?.lastError).toBe(failureMessage("capacity"));

    fallbackSizes = ["Standard_D2s_v7"];
    await lifecycle.create(ORG, OPTIONS);
    await settle(40);
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D2s_v7", zone: "1" });
    expect(cloud.vmPlacements.slice(-2)).toEqual(["Standard_D2as_v7@1", "Standard_D2s_v7@1"]);
    expect(cloud.vmPuts.at(-1)).toMatchObject({ mode: "attach", size: "Standard_D2s_v7" });
    expect(cloud.calls).not.toContain("DELETE dataDisk");
    expect(cloud.calls.filter((call) => call === "PUT dataDisk")).toHaveLength(1);
  });

  it("a delete keeps retrying transient errors instead of stopping half way", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    await lifecycle.delete({ deleteDisk: true });
    for (let i = 0; i < 15; i += 1) {
      cloud.failNext = new CloudError(409, "OperationNotAllowed", "the disk is being attached");
      await lifecycle.tick();
    }
    expect(lifecycle.row()).toMatchObject({ state: "deleting", attempts: 15 });
    expect(alarms.at(-1)).toBe(now + backoffMs(15));
    await settle();
    expect(lifecycle.row()?.state).toBe("deleted");
    expect(cloud.resources.size).toBe(0);
  });

  it("refuses resources tagged for another organization", async () => {
    cloud.resources.set("dataDisk", { provisioningState: "Succeeded", organization: "org_other" });
    await lifecycle.create(ORG, OPTIONS);
    await lifecycle.tick();
    expect(lifecycle.row()).toMatchObject({ state: "failed", lastError: "data disk is tagged for org_other, not org_test" });
    expect(cloud.calls.filter((c) => c.startsWith("PUT"))).toEqual([]);
  });

  it("parks by deleting VM and NIC only, and wakes by attaching the kept OS disk", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    lifecycle.noteHostSeen();
    expect(await lifecycle.park()).toBe(true);
    expect(lifecycle.view()?.state).toBe("parked");
    await settle();
    expect(lifecycle.row()?.state).toBe("parked");
    expect([...cloud.resources.keys()].sort()).toEqual(["dataDisk", "osDisk"]);
    expect(cloud.calls.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE vm", "DELETE nic"]);

    cloud.calls = [];
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 202 });
    expect(lifecycle.view()?.state).toBe("waking");
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", wakes: 1 });
    expect(cloud.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT nic", "PUT vm attach"]);
    expect(cloud.vmPuts.at(-1)).not.toHaveProperty("hostToken");
    expect(readyCalls).toBe(2);
  });

  it("a computer parked for a day loses its disks, and wakes as a new one", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    lifecycle.noteHostSeen();
    await lifecycle.park();
    alarms = [];
    await settle();
    expect(alarms.at(-1)).toBe(now + PARKED_DISKS_KEEP_MS);

    // An alarm early changes nothing but when it is looked at again.
    now += PARKED_DISKS_KEEP_MS / 2;
    cloud.calls = [];
    await lifecycle.tick();
    expect(lifecycle.row()?.state).toBe("parked");
    expect(cloud.calls).toEqual([]);

    now += PARKED_DISKS_KEEP_MS;
    await lifecycle.tick();
    expect(lifecycle.row()).toMatchObject({ state: "parking", disksDropped: 1 });
    expect(lifecycle.view()?.state).toBe("parked");
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "parked", disksDropped: 1, osInitialized: 0, dataUsed: 0 });
    expect([...cloud.resources.keys()]).toEqual([]);
    expect(cloud.calls.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE osDisk", "DELETE dataDisk"]);
    alarms = [];
    await lifecycle.tick();
    expect(alarms).toEqual([]);

    cloud.calls = [];
    await lifecycle.wake();
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", disksDropped: 0 });
    expect(cloud.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT dataDisk", "PUT nic", "PUT vm create"]);
    expect(cloud.vmPuts.at(-1)?.hostToken).toBe(`sph_token_for_${ORG}`);
  });

  it("a wake while its disks are being deleted builds them again once they are gone", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await settle();
    now += PARKED_DISKS_KEEP_MS;
    await lifecycle.tick();
    await lifecycle.tick();
    expect(await lifecycle.wake()).toBe(true);
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", disksDropped: 0 });
    expect(cloud.vmPuts.at(-1)?.mode).toBe("create");
    expect([...cloud.resources.keys()].sort()).toEqual(["dataDisk", "nic", "osDisk", "vm"]);
  });

  it("a wake asked for while parking happens once parked", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await lifecycle.tick();
    expect(await lifecycle.wake()).toBe(true);
    await settle();
    expect(lifecycle.row()?.state).toBe("ready");
    expect(cloud.vmPuts.at(-1)?.mode).toBe("attach");
  });

  it("only a ready computer parks", async () => {
    expect(await lifecycle.park()).toBe(false);
    await lifecycle.create(ORG, OPTIONS);
    expect(await lifecycle.park()).toBe(false);
  });

  it("resizes within the disk controller family and grows but never shrinks the disk", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    expect(await lifecycle.resize("Standard_D4ds_v5")).toMatchObject({ status: 400 });
    expect(await lifecycle.resize("Standard_D4as_v7")).toEqual({ status: 202 });
    expect(lifecycle.view()?.state).toBe("ready");
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: "Standard_D4as_v7" });
    expect(lifecycle.view()).toMatchObject({ vcpus: 4, memoryGiB: 16 });
    expect(await lifecycle.growDisk(64)).toMatchObject({ status: 400, error: expect.stringMatching(/cannot shrink/) });
    expect(await lifecycle.growDisk(256)).toEqual({ status: 200 });
    expect(lifecycle.view()?.diskGiB).toBe(256);
  });

  it("stores the resource name prefix and names every cloud call by it", async () => {
    await lifecycle.create(ORG, OPTIONS);
    expect(lifecycle.row()?.resourcePrefix).toBe("oc-org-test");
    // A computer that changed hands keeps the name it was built under.
    deps.sql.exec("UPDATE computer SET resource_prefix = 'oc-pool-abc123'");
    await settle();
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await settle();
    await lifecycle.wake();
    await settle();
    expect(await lifecycle.resize("Standard_D4as_v7")).toEqual({ status: 202 });
    await settle();
    expect(await lifecycle.growDisk(256)).toEqual({ status: 200 });
    expect(cloud.calls).toEqual(expect.arrayContaining(["DELETE vm", "PUT vm attach", "PATCH vm", "PATCH dataDisk"]));
    expect(new Set(cloud.prefixes)).toEqual(new Set(["oc-pool-abc123"]));
  });

  it("falls back to the name derived from the organization on rows from before the prefix was stored", async () => {
    await lifecycle.create(ORG, OPTIONS);
    deps.sql.exec("UPDATE computer SET resource_prefix = NULL");
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", resourcePrefix: null });
    expect(new Set(cloud.prefixes)).toEqual(new Set(["oc-org-test"]));
  });

  it("adds the prefix column to a table from before it existed", () => {
    const sql = sqlStorage();
    sql.exec(`CREATE TABLE computer (id INTEGER PRIMARY KEY, organization_id TEXT NOT NULL, state TEXT NOT NULL, size TEXT NOT NULL,
      disk_gib INTEGER NOT NULL, zone TEXT NOT NULL, ssh_public_key TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      wake_after_park INTEGER NOT NULL DEFAULT 0, delete_disk INTEGER NOT NULL DEFAULT 0, os_initialized INTEGER NOT NULL DEFAULT 0,
      replace_failed_vm INTEGER NOT NULL DEFAULT 0, wakes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
    sql.exec("INSERT INTO computer (id, organization_id, state, size, disk_gib, zone, ssh_public_key, created_at, updated_at) VALUES (1, ?, 'ready', 'Standard_D2as_v7', 128, '1', 'k', 0, 0)", ORG);
    const old = another(sql);
    expect(old.target(old.row()!)).toEqual({ organizationId: ORG, prefix: "oc-org-test" });
  });

  it("deletes VM, NIC and OS disk, keeping the data disk unless asked", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    await lifecycle.delete();
    expect(lifecycle.view()?.state).toBe("deleting");
    await settle();
    expect(lifecycle.row()?.state).toBe("deleted");
    expect(lifecycle.view()).toBeNull();
    expect([...cloud.resources.keys()]).toEqual(["dataDisk"]);
  });

  it("hands a ready pool computer over once, and leaves it alone afterwards", async () => {
    const pool = another();
    expect(pool.transfer()).toBeNull();
    await pool.create("pool-abc123", OPTIONS);
    expect(pool.row()?.resourcePrefix).toBe("oc-pool-abc123");
    for (const resource of ["dataDisk", "nic"] as const) cloud.resources.set(resource, { provisioningState: "Succeeded", organization: "pool" });
    while (pool.row()?.state === "provisioning") {
      // FakeCloud tags what it creates for ORG; a pool computer's resources say `pool`.
      for (const resource of cloud.resources.values()) resource.organization = "pool";
      await pool.tick();
    }
    expect(pool.row()?.state).toBe("ready");
    expect(pool.transfer()).toEqual({
      prefix: "oc-pool-abc123",
      size: "Standard_D2as_v7",
      diskGiB: 128,
      zone: "1",
      sshPublicKey: "ssh-rsa AAAA test",
      poolSlot: "pool-abc123",
    });
    expect(pool.row()?.state).toBe("transferred");
    expect(pool.view()).toBeNull();
    expect(pool.transfer()).toBeNull();
    expect(await pool.park()).toBe(false);
    expect(await pool.delete({ deleteDisk: true })).toMatchObject({ status: 404 });
    expect(await pool.create("pool-abc123", OPTIONS)).toMatchObject({ status: 409 });
    const calls = cloud.calls.length;
    await pool.tick();
    expect(cloud.calls.length).toBe(calls);
  });

  it("adopts a claimed computer ready on its prefix, moves the tags on the alarm, then enforces them", async () => {
    for (const kind of ["vm", "nic", "dataDisk", "osDisk"] as const) cloud.resources.set(kind, { provisioningState: "Succeeded", organization: "pool" });
    const adopted = { prefix: "oc-pool-abc123", size: "Standard_D2as_v7", diskGiB: 128, zone: "1", sshPublicKey: "k", poolSlot: "pool-abc123" };
    expect(await lifecycle.adopt(ORG, adopted)).toBe(true);
    expect(await lifecycle.adopt(ORG, adopted)).toBe(false);
    expect(lifecycle.row()).toMatchObject({ state: "ready", osInitialized: 1, tagsPending: 1, resourcePrefix: "oc-pool-abc123", poolSlot: "pool-abc123" });
    expect(lifecycle.view()).toMatchObject({ state: "ready", connected: false, vcpus: 2, diskGiB: 128 });
    expect(readyCalls).toBe(1);
    expect(alarms.at(-1)).toBe(now);
    // The tags move on the alarm; a transient failure retries with backoff.
    cloud.failNext = new CloudError(503, "ServiceUnavailable", "busy");
    await lifecycle.tick();
    expect(lifecycle.row()).toMatchObject({ state: "ready", tagsPending: 1, attempts: 1 });
    expect(alarms.at(-1)).toBe(now + backoffMs(1));
    await lifecycle.tick();
    expect(lifecycle.row()).toMatchObject({ state: "ready", tagsPending: 0, attempts: 0 });
    expect(cloud.calls.filter((c) => c === "PATCH tags claim")).toHaveLength(2);
    expect([...cloud.resources.values()].every((r) => r.organization === ORG)).toBe(true);
    // Parked and woken on the pool computer's names.
    await lifecycle.park();
    await settle();
    await lifecycle.wake();
    await settle();
    expect(lifecycle.row()?.state).toBe("ready");
    expect(new Set(cloud.prefixes)).toEqual(new Set(["oc-pool-abc123"]));
    // With the tags moved, a resource still saying `pool` is refused again.
    cloud.resources.get("vm")!.organization = "pool";
    expect(await lifecycle.park()).toBe(true);
    await lifecycle.tick();
    expect(lifecycle.row()).toMatchObject({ state: "failed", lastError: "vm is tagged for pool, not org_test" });
  });

  it("parks a claimed computer whose tags have not moved yet", async () => {
    for (const kind of ["vm", "nic", "dataDisk", "osDisk"] as const) cloud.resources.set(kind, { provisioningState: "Succeeded", organization: "pool" });
    await lifecycle.adopt(ORG, { prefix: "oc-pool-abc123", size: "Standard_D2as_v7", diskGiB: 128, zone: "1", sshPublicKey: "k", poolSlot: "pool-abc123" });
    cloud.failNext = new CloudError(409, "not_claimable", "vm is tagged for org_other, not the pool");
    await lifecycle.tick();
    // A refusal is not retried and does not fail the computer.
    expect(lifecycle.row()).toMatchObject({ state: "ready", tagsPending: 1, attempts: 0 });
    expect(await lifecycle.park()).toBe(true);
    await settle();
    expect(lifecycle.row()?.state).toBe("parked");
  });
});

// Work 168: CI's own disk at LUN 1.
describe("CI disk", () => {
  it("a computer with CI on gets its disk before the VM, in its zone, attached by the VM PUT", async () => {
    await lifecycle.create(ORG, OPTIONS);
    expect(await lifecycle.enableCiDisk()).toEqual({ status: 202 });
    await settleAll();
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskGiB: 512, ciDiskPending: 0 });
    expect(cloud.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT dataDisk", "PUT ciDisk", "PUT nic", "PUT vm create"]);
    expect(cloud.vmPuts[0]).toMatchObject({ ciDisk: true });
    expect(cloud.resources.get("ciDisk")).toMatchObject({ diskSizeGB: 512, zone: lifecycle.row()!.zone });
    expect(cloud.calls).not.toContain("PATCH vm ciDisk");
    // Idempotent once attached: the alarm only looks. Disks cannot shrink.
    cloud.calls = [];
    expect(await lifecycle.enableCiDisk()).toEqual({ status: 202 });
    await settleAll();
    expect(cloud.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
    expect(lifecycle.row()?.ciDiskPending).toBe(0);
    expect(await lifecycle.enableCiDisk(256)).toMatchObject({ status: 409 });
    expect(lifecycle.row()?.ciDiskGiB).toBe(512);
  });

  it("a CI disk made smaller than CI_DISK_GIB is grown in place on a running computer: no detach, no VM PUT", async () => {
    await lifecycle.create(ORG, OPTIONS);
    expect(await lifecycle.enableCiDisk(256)).toEqual({ status: 202 });
    await settleAll();
    expect(cloud.resources.get("ciDisk")).toMatchObject({ diskSizeGB: 256 });
    // syncCiMarker's migration: needsCiDisk until it is CI_DISK_GIB.
    expect(lifecycle.needsCiDisk()).toBe(true);
    cloud.calls = [];
    expect(await lifecycle.enableCiDisk()).toEqual({ status: 202 });
    expect(lifecycle.needsCiDisk()).toBe(false);
    await settleAll();
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskGiB: 512, ciDiskPending: 0, wakes: 0 });
    expect(cloud.calls.filter((c) => !c.startsWith("GET"))).toEqual(["PUT ciDisk"]);
    expect(cloud.resources.get("ciDisk")).toMatchObject({ diskSizeGB: 512 });
    expect(cloud.resources.get("vm")?.dataDiskLuns).toEqual([0, 1]);
  });

  it("needsCiDisk: until it is asked for once", async () => {
    expect(lifecycle.needsCiDisk()).toBe(false);
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    expect(lifecycle.needsCiDisk()).toBe(true);
    expect(await lifecycle.enableCiDisk()).toEqual({ status: 202 });
    expect(lifecycle.needsCiDisk()).toBe(false);
  });

  it("is off unless enabled: no CI disk call at all, create to delete", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settleAll();
    expect(cloud.vmPuts[0]).not.toHaveProperty("ciDisk");
    await lifecycle.delete();
    await settle();
    expect(cloud.calls.some((c) => c.includes("ciDisk"))).toBe(false);
  });

  it("enabled on a running computer: builds the disk and hot-attaches it, without stopping the VM", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    cloud.calls = [];
    alarms = [];
    expect(await lifecycle.enableCiDisk()).toEqual({ status: 202 });
    expect(alarms).toEqual([now]);
    expect(await lifecycle.enableCiDisk()).toEqual({ status: 202 });
    await settleAll();
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskPending: 0, wakes: 0 });
    expect(cloud.calls.filter((c) => !c.startsWith("GET"))).toEqual(["PUT ciDisk", "PATCH vm ciDisk"]);
    expect(cloud.resources.get("vm")?.dataDiskLuns).toEqual([0, 1]);
  });

  it("enabled on a parked computer: the wake brings the disk and the VM PUT attaches it; parking keeps it", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await settle();
    alarms = [];
    expect(await lifecycle.enableCiDisk()).toEqual({ status: 202 });
    expect(alarms).toEqual([]);
    expect(lifecycle.row()).toMatchObject({ state: "parked", ciDiskGiB: 512 });
    cloud.calls = [];
    await lifecycle.wake();
    await settleAll();
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskPending: 0 });
    expect(cloud.calls.filter((c) => c.startsWith("PUT") || c.startsWith("PATCH vm"))).toEqual(["PUT ciDisk", "PUT nic", "PUT vm attach"]);
    expect(cloud.vmPuts.at(-1)).toMatchObject({ mode: "attach", ciDisk: true });
    lifecycle.noteHostSeen();
    await lifecycle.park();
    await settle();
    expect([...cloud.resources.keys()].sort()).toEqual(["ciDisk", "dataDisk", "osDisk"]);
    cloud.calls = [];
    await lifecycle.wake();
    await settleAll();
    expect(cloud.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT nic", "PUT vm attach"]);
    expect(cloud.vmPuts.at(-1)).toMatchObject({ ciDisk: true });
  });

  it("a CI disk the cloud refuses never fails the computer: it comes up without, and the alarm stops", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await lifecycle.enableCiDisk();
    cloud.ciFails = new CloudError(400, "invalid_request", "unknown op");
    await settle();
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskPending: 1, lastError: null });
    expect(cloud.vmPuts[0]).not.toHaveProperty("ciDisk");
    expect(readyCalls).toBe(1);
    // Not retryable: one try on the alarm, then it stops, still ready.
    alarms = [];
    await lifecycle.tick();
    expect(alarms).toEqual([]);
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskPending: 0, attempts: 0 });
    // A later enable (once the platform knows the CI disk) attaches it.
    cloud.ciFails = undefined;
    expect(await lifecycle.enableCiDisk()).toEqual({ status: 202 });
    await settleAll();
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskPending: 0 });
    expect(cloud.resources.get("vm")?.dataDiskLuns).toEqual([0, 1]);
  });

  it("transient attach failures back off and stop after MAX_ATTEMPTS, leaving the computer ready", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    await lifecycle.enableCiDisk();
    cloud.ciFails = new CloudError(503, "unavailable", "try later");
    for (let i = 0; i < 15; i += 1) {
      now += POLL_MS;
      await lifecycle.tick();
    }
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskPending: 0, attempts: 0 });
    expect(cloud.calls.filter((c) => c === "PUT ciDisk").length).toBe(10);
  });

  it("a CI disk left in another zone is replaced, not attached", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await lifecycle.enableCiDisk();
    const zone = lifecycle.row()!.zone;
    cloud.resources.set("ciDisk", { provisioningState: "Succeeded", organization: ORG, zone: zone === "1" ? "2" : "1" });
    await settleAll();
    expect(lifecycle.row()?.state).toBe("ready");
    expect(cloud.calls).toContain("DELETE ciDisk");
    expect(cloud.resources.get("ciDisk")?.zone).toBe(zone);
  });

  it("deleting the computer deletes the CI disk too, even keeping the data disk; CI stays on for a computer created again", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await lifecycle.enableCiDisk();
    await settleAll();
    await lifecycle.delete();
    await settle();
    expect([...cloud.resources.keys()]).toEqual(["dataDisk"]);
    expect(await lifecycle.enableCiDisk()).toMatchObject({ status: 404 });
    await lifecycle.create(ORG, OPTIONS);
    await settleAll();
    expect(cloud.resources.get("vm")?.dataDiskLuns).toEqual([0, 1]);
  });

  it("a VM that does not report its LUNs is attached by the alarm (the PATCH is idempotent)", async () => {
    await lifecycle.create(ORG, OPTIONS);
    await lifecycle.enableCiDisk();
    await settle();
    delete cloud.resources.get("vm")!.dataDiskLuns;
    deps.sql.exec("UPDATE computer SET state = 'provisioning'");
    await settleAll();
    expect(lifecycle.row()).toMatchObject({ state: "ready", ciDiskPending: 0 });
    expect(cloud.calls).toContain("PATCH vm ciDisk");
  });

  it("refuses a computer that does not exist or is being deleted", async () => {
    expect(await lifecycle.enableCiDisk()).toMatchObject({ status: 404 });
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    await lifecycle.delete();
    expect(await lifecycle.enableCiDisk()).toMatchObject({ status: 409 });
  });

  it("adds its columns to a table from before work 168, CI off", () => {
    const sql = sqlStorage();
    sql.exec(`CREATE TABLE computer (id INTEGER PRIMARY KEY, organization_id TEXT NOT NULL, state TEXT NOT NULL, size TEXT NOT NULL,
      disk_gib INTEGER NOT NULL, zone TEXT NOT NULL, ssh_public_key TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      wake_after_park INTEGER NOT NULL DEFAULT 0, delete_disk INTEGER NOT NULL DEFAULT 0, os_initialized INTEGER NOT NULL DEFAULT 0,
      replace_failed_vm INTEGER NOT NULL DEFAULT 0, wakes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
    sql.exec("INSERT INTO computer (id, organization_id, state, size, disk_gib, zone, ssh_public_key, created_at, updated_at) VALUES (1, ?, 'ready', 'Standard_D2as_v7', 128, '1', 'k', 0, 0)", ORG);
    expect(another(sql).row()).toMatchObject({ state: "ready", ciDiskGiB: null, ciDiskPending: 0 });
  });
});

// Work 105: the operator runs the VM; the lifecycle never calls the cloud.
describe("self-managed VMs", () => {
  beforeEach(() => {
    selfManaged = true;
  });

  it("is ready at once without a cloud call or an alarm, and is offline until its host connects", async () => {
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 200 });
    expect(lifecycle.view()).toMatchObject({ state: "ready", connected: false, lastError: null });
    expect(readyCalls).toBe(1);
    connected = true;
    expect(lifecycle.view()).toMatchObject({ state: "ready", connected: true });
    // Idempotent: a second create changes nothing.
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 200 });
    expect(readyCalls).toBe(1);
    expect(cloud.calls).toEqual([]);
    expect(alarms).toEqual([]);
  });

  it("needs no platform, only the edge's own settings", async () => {
    cloud.missingNames = ["AZURE_SUBSCRIPTION_ID"];
    expect(await lifecycle.missingConfig()).toEqual([]);
    missingEdge = ["COMPUTER_HOST_TOKEN_KEY"];
    expect(await lifecycle.create(ORG, OPTIONS)).toMatchObject({ status: 503 });
    expect(lifecycle.row()).toBeUndefined();
  });

  it("never parks, wakes, resizes or grows a disk", async () => {
    await lifecycle.create(ORG, OPTIONS);
    expect(await lifecycle.enableCiDisk()).toMatchObject({ status: 409 });
    expect(await lifecycle.park()).toBe(false);
    expect(await lifecycle.wake()).toBe(false);
    expect(await lifecycle.resize("Standard_D8as_v7")).toMatchObject({ status: 409 });
    expect(await lifecycle.growDisk(256)).toMatchObject({ status: 409 });
    await lifecycle.tick();
    expect(lifecycle.row()).toMatchObject({ state: "ready", size: OPTIONS.size, diskGiB: 128 });
    expect(cloud.calls).toEqual([]);
    expect(alarms).toEqual([]);
  });

  it("forgets the computer on delete and leaves the VM alone; create brings it back", async () => {
    await lifecycle.create(ORG, OPTIONS);
    expect(await lifecycle.delete({ deleteDisk: true })).toEqual({ status: 200 });
    expect(lifecycle.view()).toBeNull();
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 200 });
    expect(lifecycle.row()?.state).toBe("ready");
    expect(cloud.calls).toEqual([]);
  });

  it("takes over a row the gateway managed before: parked or failed becomes ready, with no step left to run", async () => {
    selfManaged = false;
    await lifecycle.create(ORG, OPTIONS);
    await settle();
    await lifecycle.park();
    await settle();
    expect(lifecycle.row()?.state).toBe("parked");
    selfManaged = true;
    cloud.calls = [];
    alarms = [];
    expect(await lifecycle.create(ORG, OPTIONS)).toEqual({ status: 200 });
    expect(lifecycle.row()?.state).toBe("ready");
    expect(cloud.calls).toEqual([]);
    expect(alarms).toEqual([]);
  });

  it("still refuses another organization's computer", async () => {
    await lifecycle.create(ORG, OPTIONS);
    expect(await lifecycle.create("org_other", OPTIONS)).toMatchObject({ status: 409 });
  });
});
