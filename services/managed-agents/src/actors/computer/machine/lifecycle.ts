// An organization's computer, as its ComputerDurableObject keeps it (work
// 052; ported from dash-cal src/computer-lifecycle.ts and extended with
// parking, decision 10): one `computer` row and a state machine driven by the
// Durable Object's alarm.
//
//   provisioning → ready ⇄ resizing
//                  ready → parking → parked → waking → ready
//   any → deleting → deleted            failed → (create again) → provisioning
//
// Warm pool (pool.ts): a pool computer's own row goes ready → transferred
// when an organization claims it, after which that object never touches the
// computer again; the claiming organization's row starts at `ready`
// (`adopt`), with the pool computer's prefix, size and disks, and moves the
// resources' tags from `pool` to itself on its next alarm (`tags_pending`).
//
// Provisioning and waking are the same idempotent step: each alarm looks at
// what exists (data disk, NIC, VM), PUTs what is missing and polls
// provisioningState, so a retry or a second `create` just looks again. The VM
// is created from the image the first time, and attached to its kept OS disk
// after a park. Transient cloud errors back off and retry; a refusal (4xx), a
// failed VM or too many attempts leave the row `failed` with its error.
// Parking deletes the VM and NIC and keeps both disks, for a day
// (PARKED_DISKS_KEEP_MS): a computer still parked then parks again, this time
// deleting its OS, data and CI disks too (`disks_dropped`), and wakes as a new
// one. Deleting never gives up on a transient error: a row left `failed`
// mid-delete leaks what is left.
//
// Capacity (work 106, placement.ts): a create or wake works out, once, every
// placement it may try (`attempt`): the size the computer last ran on
// (`preferred_size`), the size asked for, then the deployment's other sizes
// of that shape, each in every zone. When the cloud has no capacity or quota
// for the row's size in its zone, the row moves to the next one and the same
// step builds it there. The data disk is zonal, so a zone change deletes and
// recreates it; that only happens while it is still empty (no host has ever
// said hello). A computer whose disk holds data keeps its zone and can only
// change size.
//
// Every cloud call names the computer by its stored resource name prefix
// (`resource_prefix`), not by a name derived from the organization id at
// each call: a computer can change hands and keep its name. Rows from
// before the column existed have it NULL and use the derived name, which is
// what they were created with.
//
// Self-managed VMs (work 105, `selfManaged`): the operator runs the VM and
// this machine never calls the cloud. `create` writes the row `ready` and it
// stays there: no park, wake, resize, disk growth or alarm step; `delete`
// only forgets the row. Whether the computer is usable is whether its host
// is connected (`view().connected`).
//
// CI disk (work 168, `enableCiDisk`): a computer with CI on has a second
// Premium SSD v2 disk at LUN 1 (`ci_disk_gib` set), which the host mounts at
// /ci. Create and wake PUT it before the VM, in the row's zone, and the VM PUT
// attaches it. A computer that is already running gets it hot-attached by the
// alarm (`ci_disk_pending`, like `tags_pending`). It is CI's alone: any
// failure to create or attach it is logged and retried later, never fails the
// computer, which then runs without it (CI falls back to /data/ci). Parking
// keeps it; deleting the computer deletes it (it holds only a cache).

import type { CloudResource, CloudResourceKind, CloudTarget } from "./cloud-contract.js";
import { CloudError, type ComputerCloud } from "./cloud.js";
import { ComputersNotConfigured, type PublicComputer } from "../config.js";
import type { PublicComputerState } from "../contract.js";
import { type FailureCode, failureMessage } from "./failure.js";
import { POOL_TAG, computerName, ownerTag } from "../../../ids/computer-names.js";
import { type Placement, candidates, isCapacity, isQuota, nvmeSize, sizeShape, validSize } from "./placement.js";

/** The CI disk's size when CI is turned on (work 168; the platform's resources.ts CI_DISK_GIB). */
export const CI_DISK_GIB = 512;
/** The CI disk's LUN on the VM; the data disk is at 0. */
const CI_DISK_LUN = 1;

export type ComputerState =
  | "provisioning"
  | "ready"
  | "resizing"
  | "parking"
  | "parked"
  | "waking"
  | "failed"
  | "deleting"
  | "deleted"
  /** A pool computer handed to an organization: no longer this row's to manage. */
  | "transferred";

export interface LifecycleDeps {
  sql: SqlStorage;
  /** The cloud; throws ComputersNotConfigured when there is none. */
  cloud(): ComputerCloud;
  /** Edge settings still missing (host token key, gateway URL, bindings). */
  missingConfig(): string[];
  /** The organization's host token and the URL its host dials, for a VM's first boot. */
  hostToken(organizationId: string): Promise<string>;
  gatewayUrl(organizationId: string): string;
  setAlarm(at: number): Promise<void>;
  hostConnected(): boolean;
  /** Work 106: the zones a new computer may be placed in, most preferred first (config.ts `zones`: never empty). */
  zones(): readonly string[];
  /** Work 106: the sizes the deployment builds computers on, in the order tried (config.ts `sizes`). */
  sizes(): readonly string[];
  /** The operator runs the VMs (COMPUTER_VMS=self-managed): the cloud is never called. */
  selfManaged?(): boolean;
  /** The computer became ready (created or woken): counts as activity, so it is not parked at once. */
  onReady?(): void;
  now?: () => number;
  sshPublicKey?: () => Promise<string>;
}

export interface CreateOptions {
  /** The size asked for (the plan's); with no capacity for it, another of its shape (placement.ts). */
  size: string;
  diskGiB: number;
  /** Resource name prefix; default the one derived from the organization id. */
  prefix?: string;
}

/** A warm pool computer as the claiming organization's row adopts it. */
export interface AdoptedComputer {
  prefix: string;
  size: string;
  diskGiB: number;
  zone: string;
  sshPublicKey: string;
  /** The pool slot id it was built under. */
  poolSlot: string;
}

/** An HTTP-shaped answer, so routes can pass it through. */
export interface LifecycleReply {
  status: number;
  error?: string;
}

export type ComputerRow = {
  organizationId: string;
  state: ComputerState;
  size: string;
  diskGiB: number;
  zone: string;
  sshPublicKey: string;
  attempts: number;
  lastError: string | null;
  /** A `FailureCode`: why it is `failed` (work 111). Null in every other state. */
  failureCode: string | null;
  /** A wake was asked for while parking: wake as soon as parked. */
  wakeAfterPark: number;
  /** Delete the data disk too (deleting only). */
  deleteDisk: number;
  /** A host has said hello from this computer: its OS disk is provisioned and may be attached on wake. */
  osInitialized: number;
  /** A host has used the data disk: it is never deleted to change zone, so the computer keeps its zone. */
  dataUsed: number;
  /** Created again after `failed`: a VM left in Failed is deleted and built again, not PUT over. */
  replaceFailedVm: number;
  /** Times woken; a notice is posted once per thread per wake. */
  wakes: number;
  /** Resource name prefix; null on rows from before it was stored (the derived name). */
  resourcePrefix: string | null;
  /** The warm pool slot this computer was claimed from, if any. */
  poolSlot: string | null;
  /** Claimed from the pool and its resources still tagged `pool`: the alarm moves them. */
  tagsPending: number;
  /** The size the computer last became ready on: tried first when it is built again. Null: never ready. */
  preferredSize: string | null;
  /** JSON `Attempt`: the placements of the create or wake under way (or last run). Null on rows from before work 106. */
  attempt: string | null;
  /** Work 168: the CI disk's size, when CI is on; null: no CI disk. */
  ciDiskGiB: number | null;
  /** The CI disk is wanted but not attached yet: the alarm attaches it to the running VM. */
  ciDiskPending: number;
  /** Parked long enough that its disks go (PARKED_DISKS_KEEP_MS): set when that parking starts, cleared by a wake. */
  disksDropped: number;
  createdAt: number;
  updatedAt: number;
};

/**
 * A create or wake's placements, worked out when it began: `size` and `zone`
 * of the row are `candidates[index]`, and a capacity failure moves to the next.
 */
export interface Attempt {
  /** The size the create or wake asked for. */
  asked: string;
  candidates: Placement[];
  index: number;
}

/** Null on rows from before work 106, and for a value that is not an attempt (the row then fails on capacity as before). */
export function readAttempt(row: Pick<ComputerRow, "attempt">): Attempt | null {
  try {
    const attempt = row.attempt ? (JSON.parse(row.attempt) as Attempt) : null;
    return attempt && Array.isArray(attempt.candidates) && Number.isInteger(attempt.index) ? attempt : null;
  } catch {
    return null;
  }
}

function writeAttempt(attempt: Attempt): string {
  return JSON.stringify(attempt);
}

/** Not worth retrying: the computer fails now, for this reason. */
class Fatal extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
  ) {
    super(message);
  }
}

/** Why a step's error fails the computer. `fatal`: at once; otherwise its retries ran out. */
function failureCode(error: unknown, fatal: boolean): FailureCode {
  if (error instanceof Fatal) return error.code;
  if (error instanceof ComputersNotConfigured) return "not_configured";
  if (error instanceof CloudError) {
    if (error.code === "not_configured") return "not_configured";
    // A disk or a network card can be refused for quota too, not only the VM.
    if (isCapacity(error.code, error.message)) return "capacity";
    // Refused outright: nothing a retry changes. Otherwise it was worth retrying, and never got through.
    return fatal ? "internal" : "unavailable";
  }
  return "internal";
}

export const POLL_MS = 15_000;
/**
 * How long a parked computer keeps its disks. A parked Premium SSD v2 data
 * disk still pays for its provisioned IOPS and throughput (resources.ts), about
 * $110 a month, so a computer parked longer than this loses its disks and
 * wakes as a new one.
 */
export const PARKED_DISKS_KEEP_MS = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 10_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const MAX_DISK_GIB = 65_536;
const SELF_MANAGED = "this gateway does not manage the computer's VM";

export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
}

const SELECT = `SELECT organization_id AS organizationId, state, size, disk_gib AS diskGiB, zone,
  ssh_public_key AS sshPublicKey, attempts, last_error AS lastError, failure_code AS failureCode, wake_after_park AS wakeAfterPark,
  delete_disk AS deleteDisk, os_initialized AS osInitialized, data_used AS dataUsed, replace_failed_vm AS replaceFailedVm, wakes,
  resource_prefix AS resourcePrefix, pool_slot AS poolSlot, tags_pending AS tagsPending,
  preferred_size AS preferredSize, attempt, ci_disk_gib AS ciDiskGiB, ci_disk_pending AS ciDiskPending, disks_dropped AS disksDropped, created_at AS createdAt,
  updated_at AS updatedAt FROM computer WHERE id = 1`;

const PUBLIC_STATE: Record<Exclude<ComputerState, "deleted" | "transferred">, PublicComputerState> = {
  provisioning: "provisioning",
  ready: "ready",
  // The VM exists throughout a resize; it restarts on its new size.
  resizing: "ready",
  parking: "parked",
  parked: "parked",
  waking: "waking",
  failed: "failed",
  deleting: "deleting",
};

export class ComputerLifecycle {
  constructor(private readonly deps: LifecycleDeps) {
    deps.sql.exec(`
      CREATE TABLE IF NOT EXISTS computer (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        organization_id TEXT NOT NULL,
        state TEXT NOT NULL,
        size TEXT NOT NULL,
        disk_gib INTEGER NOT NULL,
        zone TEXT NOT NULL,
        ssh_public_key TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        failure_code TEXT,
        wake_after_park INTEGER NOT NULL DEFAULT 0,
        delete_disk INTEGER NOT NULL DEFAULT 0,
        os_initialized INTEGER NOT NULL DEFAULT 0,
        data_used INTEGER NOT NULL DEFAULT 0,
        replace_failed_vm INTEGER NOT NULL DEFAULT 0,
        wakes INTEGER NOT NULL DEFAULT 0,
        resource_prefix TEXT,
        pool_slot TEXT,
        tags_pending INTEGER NOT NULL DEFAULT 0,
        preferred_size TEXT,
        attempt TEXT,
        ci_disk_gib INTEGER,
        ci_disk_pending INTEGER NOT NULL DEFAULT 0,
        disks_dropped INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    // Columns added after the table first shipped (no migration step: NULL means "derive").
    // `backfill` runs once, when the column is new.
    const added: Array<[column: string, backfill?: string]> = [
      ["resource_prefix TEXT"],
      ["pool_slot TEXT"],
      ["tags_pending INTEGER NOT NULL DEFAULT 0"],
      // A computer from before work 106 keeps trying the size it has first.
      ["preferred_size TEXT", "UPDATE computer SET preferred_size = size"],
      ["attempt TEXT"],
      // Until now one flag said both "the OS disk booted" and "the data disk is in use".
      ["data_used INTEGER NOT NULL DEFAULT 0", "UPDATE computer SET data_used = os_initialized"],
      // A computer that failed before work 111 has only its error's text: read it this once.
      [
        "failure_code TEXT",
        `UPDATE computer SET failure_code = CASE
           WHEN last_error LIKE '%not configured%' THEN 'not_configured'
           WHEN last_error LIKE '%quota%' OR last_error LIKE '%capacity%' OR last_error LIKE '%allocation%'
             OR last_error LIKE '%SkuNotAvailable%' OR last_error LIKE '%NotAvailableForSubscription%' THEN 'capacity'
           WHEN last_error LIKE '%tagged for%' THEN 'inconsistent'
           ELSE 'internal' END
         WHERE state = 'failed'`,
      ],
      // Work 168: no computer had a CI disk before.
      ["ci_disk_gib INTEGER"],
      ["ci_disk_pending INTEGER NOT NULL DEFAULT 0"],
      ["disks_dropped INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [column, backfill] of added) {
      try {
        deps.sql.exec(`ALTER TABLE computer ADD COLUMN ${column}`);
      } catch {
        // Already there.
        continue;
      }
      if (backfill) deps.sql.exec(backfill);
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  row(): ComputerRow | undefined {
    return [...this.deps.sql.exec<ComputerRow>(SELECT)][0];
  }

  /** What every cloud call names: the organization (tags, host id) and the stored name prefix. */
  target(row: ComputerRow): CloudTarget {
    return { organizationId: row.organizationId, prefix: row.resourcePrefix ?? computerName(row.organizationId) };
  }

  /** The dashboard's view; null when there is no computer. */
  view(): PublicComputer | null {
    const row = this.row();
    if (!row || row.state === "deleted" || row.state === "transferred") return null;
    return {
      state: PUBLIC_STATE[row.state],
      connected: this.deps.hostConnected(),
      ...sizeShape(row.size),
      diskGiB: row.diskGiB,
      lastError: row.state === "failed" ? failureMessage(row.failureCode) : null,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
  }

  /** Every setting still missing, edge and platform; empty when computers can be created. */
  async missingConfig(): Promise<string[]> {
    const missing = this.deps.missingConfig();
    if (this.selfManaged()) return missing;
    if (missing.includes("RUNTIMES")) return missing;
    try {
      return [...missing, ...(await this.deps.cloud().missing())];
    } catch (error) {
      return [...missing, `platform (${message(error)})`];
    }
  }

  /**
   * Creates the computer if there is none, wakes a parked one, retries a
   * failed one; otherwise leaves it as it is. Idempotent.
   */
  async create(organizationId: string, options: CreateOptions): Promise<LifecycleReply> {
    const existing = this.row();
    if (existing && existing.organizationId !== organizationId) {
      return { status: 409, error: "this computer belongs to another organization" };
    }
    if (existing?.state === "transferred") return { status: 409, error: "this computer was handed to an organization" };
    if (this.selfManaged()) return this.createSelfManaged(organizationId, options);
    if (existing?.state === "parked" || existing?.state === "parking") {
      await this.wake();
      return { status: 202 };
    }
    if (existing && existing.state !== "failed" && existing.state !== "deleted") {
      if (existing.state === "deleting") return { status: 409, error: "the computer is being deleted" };
      if (existing.state === "provisioning" || existing.state === "waking") await this.deps.setAlarm(this.now());
      return { status: 200 };
    }
    if (!validSize(options.size)) return { status: 500, error: `invalid size configured: ${options.size}` };
    if (!Number.isInteger(options.diskGiB) || options.diskGiB < 1 || options.diskGiB > MAX_DISK_GIB) {
      return { status: 500, error: `invalid disk size configured: ${options.diskGiB}` };
    }
    const missing = await this.missingConfig();
    if (missing.length) return { status: 503, error: new ComputersNotConfigured(missing).message };
    // Generated before reading the row again: nothing may interleave between that read and the write.
    const sshPublicKey = await (this.deps.sshPublicKey ?? throwawaySshPublicKey)();
    const now = this.now();
    const row = this.row();
    if (row && row.state !== "failed" && row.state !== "deleted") return { status: 200 };
    if (row) {
      // Again after a failure or a delete: same names, so kept disks are reused.
      // The size asked for is the configured one again and every placement is
      // tried anew (a failure may be capacity); the disk stays what it was
      // unless the computer was deleted.
      const first = this.begin(row, options.size);
      this.deps.sql.exec(
        `UPDATE computer SET state = 'provisioning', attempts = 0, last_error = NULL, failure_code = NULL, wake_after_park = 0,
           delete_disk = 0, disks_dropped = 0, replace_failed_vm = 1, updated_at = ?,
           size = ?, zone = ?, attempt = ?,
           disk_gib = CASE WHEN state = 'deleted' THEN ? ELSE disk_gib END
         WHERE id = 1`,
        now,
        first.size,
        first.zone,
        first.attempt,
        options.diskGiB,
      );
    } else {
      const first = this.begin(null, options.size);
      this.deps.sql.exec(
        `INSERT INTO computer (id, organization_id, state, size, disk_gib, zone, ssh_public_key, resource_prefix, attempt, created_at, updated_at)
         VALUES (1, ?, 'provisioning', ?, ?, ?, ?, ?, ?, ?, ?)`,
        organizationId,
        first.size,
        options.diskGiB,
        first.zone,
        sshPublicKey,
        options.prefix ?? computerName(organizationId),
        first.attempt,
        now,
        now,
      );
    }
    await this.deps.setAlarm(now);
    return { status: 202 };
  }

  /**
   * Self-managed: there is nothing to build, so the row is `ready` at once,
   * whatever it was (a row from before the gateway was switched to
   * self-managed included). The size and disk are the configured ones, kept
   * for the row's shape only: the gateway does not know the operator's VM.
   */
  private async createSelfManaged(organizationId: string, options: CreateOptions): Promise<LifecycleReply> {
    const missing = this.deps.missingConfig();
    if (missing.length) return { status: 503, error: new ComputersNotConfigured(missing).message };
    const row = this.row();
    if (row?.state === "ready") return { status: 200 };
    const now = this.now();
    if (row) {
      this.deps.sql.exec(
        `UPDATE computer SET state = 'ready', attempts = 0, last_error = NULL, failure_code = NULL, wake_after_park = 0, delete_disk = 0,
           replace_failed_vm = 0, tags_pending = 0, updated_at = ? WHERE id = 1`,
        now,
      );
    } else {
      this.deps.sql.exec(
        `INSERT INTO computer (id, organization_id, state, size, disk_gib, zone, ssh_public_key, resource_prefix, created_at, updated_at)
         VALUES (1, ?, 'ready', ?, ?, ?, '', ?, ?, ?)`,
        organizationId,
        options.size,
        options.diskGiB,
        this.deps.zones()[0]!,
        options.prefix ?? computerName(organizationId),
        now,
        now,
      );
    }
    this.deps.onReady?.();
    return { status: 200 };
  }

  private selfManaged(): boolean {
    return this.deps.selfManaged?.() ?? false;
  }

  /**
   * The placements of a create or wake that starts now and asks for `asked`,
   * as the row's next size, zone and attempt. `row` is the computer so far
   * (null: none): its last size goes first, and a data disk a host has used
   * keeps its zone.
   */
  private begin(row: ComputerRow | null, asked: string): Placement & { attempt: string } {
    const all = candidates({
      asked,
      sizes: this.deps.sizes(),
      zones: this.deps.zones(),
      preferred: row?.preferredSize,
      pinnedZone: row?.dataUsed ? row.zone : null,
    });
    return { ...all[0]!, attempt: writeAttempt({ asked, candidates: all, index: 0 }) };
  }

  /**
   * Wakes a parked computer (or one being parked, once it is). True if it is
   * now waking or will be. With `size`, that is the size asked for (the
   * organization's plan's: a downsize happens here, never on a running
   * computer); a size on another disk controller is ignored. Without, the
   * size it had. The VM comes back on the size it last ran on when that has
   * the shape asked for, else on the size asked for (`begin`).
   */
  async wake(size?: string): Promise<boolean> {
    const row = this.row();
    if (!row) return false;
    let asked = row.size;
    if (size && size !== row.size && (row.state === "parked" || row.state === "parking")) {
      if (validSize(size) && nvmeSize(size) === nvmeSize(row.size)) {
        this.deps.sql.exec("UPDATE computer SET size = ?, updated_at = ? WHERE id = 1", size, this.now());
        asked = size;
      } else {
        console.warn(JSON.stringify({ level: "warn", event: "computer.wake_size_ignored", accountId: row.organizationId, from: row.size, to: size }));
      }
    }
    if (row.state === "parking") {
      this.deps.sql.exec("UPDATE computer SET wake_after_park = 1 WHERE id = 1 AND state = 'parking'");
      return true;
    }
    if (row.state !== "parked") return false;
    const first = this.begin(row, asked);
    this.deps.sql.exec(
      `UPDATE computer SET state = 'waking', attempts = 0, last_error = NULL, wakes = wakes + 1, disks_dropped = 0,
         size = ?, zone = ?, attempt = ?, updated_at = ?
       WHERE id = 1 AND state = 'parked'`,
      first.size,
      first.zone,
      first.attempt,
      this.now(),
    );
    await this.deps.setAlarm(this.now());
    return true;
  }

  /** Starts parking a ready computer: its VM and NIC go, its disks stay. */
  async park(): Promise<boolean> {
    if (this.selfManaged()) return false;
    const row = this.row();
    if (row?.state !== "ready") return false;
    this.transition("ready", "parking", null);
    await this.deps.setAlarm(this.now());
    return true;
  }

  /**
   * A pool computer's own row hands it over: ready → transferred, and what
   * the claiming organization's row needs. Null when it is not a ready
   * computer (the caller checks that its host is connected).
   */
  transfer(): AdoptedComputer | null {
    const row = this.row();
    if (row?.state !== "ready") return null;
    this.transition("ready", "transferred", null);
    return {
      prefix: this.target(row).prefix,
      size: row.size,
      diskGiB: row.diskGiB,
      zone: row.zone,
      sshPublicKey: row.sshPublicKey,
      poolSlot: row.organizationId,
    };
  }

  /**
   * The organization claimed a warm pool computer: its row starts `ready`,
   * on the pool computer's resources (prefix, size, disks), already through
   * first boot. The tags move on the alarm set here, so the claim answers
   * without waiting for the cloud. False when the organization already has
   * a row (the caller only claims when it has none).
   */
  async adopt(organizationId: string, computer: AdoptedComputer): Promise<boolean> {
    if (this.row()) return false;
    const now = this.now();
    this.deps.sql.exec(
      `INSERT INTO computer (id, organization_id, state, size, preferred_size, disk_gib, zone, ssh_public_key, os_initialized, data_used,
         resource_prefix, pool_slot, tags_pending, created_at, updated_at)
       VALUES (1, ?, 'ready', ?, ?, ?, ?, ?, 1, 1, ?, ?, 1, ?, ?)`,
      organizationId,
      computer.size,
      computer.size,
      computer.diskGiB,
      computer.zone,
      computer.sshPublicKey,
      computer.prefix,
      computer.poolSlot,
      now,
      now,
    );
    this.deps.onReady?.();
    await this.deps.setAlarm(now);
    return true;
  }

  /** A host said hello: its OS disk has been through first boot, so a wake may attach it. */
  noteHostSeen(): void {
    this.deps.sql.exec("UPDATE computer SET os_initialized = 1, data_used = 1 WHERE id = 1 AND (os_initialized = 0 OR data_used = 0)");
  }

  /** CPU and memory: the VM restarts on the new size, disks stay. A parked computer takes it on waking. */
  async resize(size: string): Promise<LifecycleReply> {
    const row = this.row();
    if (!row || row.state === "deleted" || row.state === "transferred") return { status: 404, error: "no computer" };
    if (this.selfManaged()) return { status: 409, error: SELF_MANAGED };
    if (!validSize(size)) return { status: 400, error: `invalid size ${size}` };
    if (size === row.size) return { status: 200 };
    // The OS finds its disks by controller: NVMe (v6/v7) and SCSI sizes do not mix.
    if (nvmeSize(size) !== nvmeSize(row.size)) return { status: 400, error: `${size} uses another disk controller than ${row.size}` };
    if (row.state === "parked") {
      this.deps.sql.exec("UPDATE computer SET size = ?, updated_at = ? WHERE id = 1", size, this.now());
      return { status: 200 };
    }
    if (row.state !== "ready") return { status: 409, error: `the computer is ${row.state}` };
    try {
      await this.deps.cloud().resizeVm(this.target(row), size);
    } catch (error) {
      return { status: 502, error: message(error) };
    }
    this.deps.sql.exec(
      "UPDATE computer SET state = 'resizing', size = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE id = 1",
      size,
      this.now(),
    );
    await this.deps.setAlarm(this.now());
    return { status: 202 };
  }

  /** Disk, online; it can only grow. The VM grows its filesystem itself. */
  async growDisk(diskGiB: number): Promise<LifecycleReply> {
    const row = this.row();
    if (!row || row.state === "deleted" || row.state === "transferred") return { status: 404, error: "no computer" };
    if (this.selfManaged()) return { status: 409, error: SELF_MANAGED };
    if (!Number.isInteger(diskGiB) || diskGiB > MAX_DISK_GIB) return { status: 400, error: `invalid disk size ${diskGiB}` };
    if (diskGiB < row.diskGiB) return { status: 400, error: `disks cannot shrink: ${row.diskGiB} GiB now, ${diskGiB} GiB asked` };
    if (!["ready", "resizing", "parked"].includes(row.state)) return { status: 409, error: `the computer is ${row.state}` };
    if (diskGiB === row.diskGiB) return { status: 200 };
    try {
      await this.deps.cloud().growDataDisk(this.target(row), diskGiB);
    } catch (error) {
      return { status: 502, error: message(error) };
    }
    this.deps.sql.exec("UPDATE computer SET disk_gib = ?, updated_at = ? WHERE id = 1", diskGiB, this.now());
    return { status: 200 };
  }

  /**
   * Turns the CI disk on (work 168): idempotent. A running computer gets it
   * hot-attached by the alarm (which only looks when it is attached already:
   * calling again is how an attach that gave up is tried again); a parked,
   * failed or still starting one on its next create or wake. 202: on its
   * way. A bigger size grows the disk in place (Premium SSD v2 grows
   * online; the host's oc-ci-disk grows /ci's ext4 within 2 minutes); a
   * smaller one is 409: disks cannot shrink.
   */
  async enableCiDisk(diskGiB: number = CI_DISK_GIB): Promise<LifecycleReply> {
    const row = this.row();
    if (!row || row.state === "deleted" || row.state === "transferred") return { status: 404, error: "no computer" };
    if (this.selfManaged()) return { status: 409, error: SELF_MANAGED };
    if (!Number.isInteger(diskGiB) || diskGiB < 1 || diskGiB > MAX_DISK_GIB) return { status: 400, error: `invalid disk size ${diskGiB}` };
    if (row.ciDiskGiB !== null && diskGiB < row.ciDiskGiB) {
      return { status: 409, error: `the CI disk is ${row.ciDiskGiB} GiB already: disks cannot shrink` };
    }
    if (row.state === "deleting") return { status: 409, error: "the computer is being deleted" };
    // Running (or restarting on a new size): attach it now. Otherwise the next create or wake builds it.
    const running = row.state === "ready" || row.state === "resizing";
    this.deps.sql.exec(
      "UPDATE computer SET ci_disk_gib = ?, ci_disk_pending = ?, updated_at = ? WHERE id = 1",
      diskGiB,
      running ? 1 : 0,
      this.now(),
    );
    console.log(JSON.stringify({ level: "info", event: "computer.ci_disk_enabled", accountId: row.organizationId, diskGiB, state: row.state }));
    if (row.state === "ready" || row.state === "provisioning" || row.state === "waking") await this.deps.setAlarm(this.now());
    return { status: 202 };
  }

  /**
   * Whether turning CI on still owes `enableCiDisk`: a computer of ours with
   * no CI disk asked for yet, or one smaller than CI_DISK_GIB (a disk made
   * when it was smaller: syncCiMarker's enableCiDisk grows it).
   */
  needsCiDisk(): boolean {
    const row = this.row();
    if (!row || this.selfManaged()) return false;
    if (row.state === "deleted" || row.state === "transferred" || row.state === "deleting") return false;
    return row.ciDiskGiB === null || row.ciDiskGiB < CI_DISK_GIB;
  }

  /** Deletes the VM, NIC and OS disk; the data disk only with `deleteDisk`. */
  async delete(options: { deleteDisk?: boolean } = {}): Promise<LifecycleReply> {
    const row = this.row();
    if (!row || row.state === "deleted" || row.state === "transferred") return { status: 404, error: "no computer" };
    if (this.selfManaged()) {
      // The VM is the operator's to delete: the gateway only forgets the computer.
      this.transition(row.state, "deleted", null);
      return { status: 200 };
    }
    this.deps.sql.exec(
      "UPDATE computer SET state = 'deleting', delete_disk = ?, attempts = 0, last_error = NULL, failure_code = NULL, updated_at = ? WHERE id = 1",
      options.deleteDisk ? 1 : 0,
      this.now(),
    );
    await this.deps.setAlarm(this.now());
    return { status: 202 };
  }

  /** One step of whatever the computer is doing; the Durable Object's alarm calls it. */
  async tick(): Promise<void> {
    const row = this.row();
    if (!row || this.selfManaged()) return;
    if (row.state === "ready" && row.tagsPending) return this.moveTags(row);
    if (row.state === "ready" && row.ciDiskPending) return this.attachCiDisk(row);
    let next: number | null;
    try {
      if (row.state === "provisioning" || row.state === "waking") next = await this.ensureRunning(row);
      else if (row.state === "resizing") next = await this.awaitResize(row);
      else if (row.state === "parking") {
        // A computer parked past PARKED_DISKS_KEEP_MS parks again with its disks (the CI disk only when CI is on).
        const disks = row.disksDropped ? (["osDisk", ...(row.ciDiskGiB !== null ? (["ciDisk"] as const) : []), "dataDisk"] as const) : [];
        next = await this.teardown(row, ["vm", "nic", ...disks], "parked");
      } else if (row.state === "parked") next = this.parkedStep(row);
      else if (row.state === "deleting") {
        // The CI disk is a cache: it goes with the computer, kept data disk or not. Only a
        // computer with CI on asks (a platform from before work 168 refuses the kind).
        const ci = row.ciDiskGiB !== null ? (["ciDisk"] as const) : [];
        next = await this.teardown(row, ["vm", "nic", "osDisk", ...ci, ...(row.deleteDisk ? (["dataDisk"] as const) : [])], "deleted");
      } else return;
      this.deps.sql.exec("UPDATE computer SET attempts = 0 WHERE id = 1 AND state = ?", row.state);
    } catch (error) {
      const text = message(error);
      const attempts = row.attempts + 1;
      const fatal =
        error instanceof Fatal ||
        error instanceof ComputersNotConfigured ||
        (error instanceof CloudError && !error.retryable);
      console.error(
        JSON.stringify({ level: "error", event: "computer.lifecycle_error", accountId: row.organizationId, state: row.state, attempts, fatal, message: text }),
      );
      // A delete that stops half way leaks what is left, and nothing comes back for it: keep trying.
      if (fatal || (attempts >= MAX_ATTEMPTS && row.state !== "deleting")) {
        this.fail(row, failureCode(error, fatal), text, attempts);
        return;
      }
      this.deps.sql.exec(
        "UPDATE computer SET attempts = ?, last_error = ?, updated_at = ? WHERE id = 1 AND state = ?",
        attempts,
        text,
        this.now(),
        row.state,
      );
      next = backoffMs(attempts);
    }
    if (next !== null) await this.deps.setAlarm(this.now() + next);
  }

  /**
   * A claimed pool computer's resources still say `organization=pool`: move
   * them to the organization. It runs fine meanwhile (`ours` accepts the
   * pool tag while `tags_pending`), so failures only retry with backoff and
   * then stop with an error in the logs, leaving the flag set; they never
   * fail the computer.
   */
  private async moveTags(row: ComputerRow): Promise<void> {
    try {
      await this.deps.cloud().claimTags(this.target(row));
      this.deps.sql.exec("UPDATE computer SET tags_pending = 0, attempts = 0, updated_at = ? WHERE id = 1", this.now());
      console.log(JSON.stringify({ level: "info", event: "computer.pool_tags_moved", accountId: row.organizationId, poolSlot: row.poolSlot }));
      if (this.row()?.ciDiskPending) await this.deps.setAlarm(this.now());
    } catch (error) {
      const attempts = row.attempts + 1;
      const fatal = error instanceof ComputersNotConfigured || (error instanceof CloudError && !error.retryable);
      console.error(
        JSON.stringify({ level: "error", event: "computer.pool_tags_failed", accountId: row.organizationId, attempts, fatal, message: message(error) }),
      );
      const giveUp = fatal || attempts >= MAX_ATTEMPTS;
      this.deps.sql.exec("UPDATE computer SET attempts = ? WHERE id = 1", giveUp ? 0 : attempts);
      if (giveUp) return;
      await this.deps.setAlarm(this.now() + backoffMs(attempts));
    }
  }

  /** Data disk, NIC, VM: whatever is missing is PUT, then polled until it succeeded. */
  private async ensureRunning(row: ComputerRow): Promise<number | null> {
    const cloud = this.deps.cloud();
    const org = row.organizationId;
    const target = this.target(row);

    let disk = this.ours(row, await cloud.get(target, "dataDisk"), "data disk");
    if (disk?.zone && disk.zone !== row.zone) return this.clearZone(row, disk);
    disk ??= await cloud.putDataDisk(target, { diskGiB: row.diskGiB, zone: row.zone });
    if (!succeeded(disk)) return POLL_MS;

    // CI's disk, when CI is on: built before the VM so its PUT attaches it.
    let ciDisk = false;
    if (row.ciDiskGiB !== null) {
      const ci = await this.ensureCiDisk(row);
      if (ci === "wait") return POLL_MS;
      ciDisk = ci === "ready";
    }

    let nic = this.ours(row, await cloud.get(target, "nic"), "network interface");
    nic ??= await cloud.putNic(target);
    if (!succeeded(nic)) return POLL_MS;

    let vm = this.ours(row, await cloud.get(target, "vm"), "VM");
    if (vm?.provisioningState === "Failed" && row.replaceFailedVm) {
      // A failed VM left from an earlier try: delete it and build it again
      // rather than PUT over it.
      await cloud.delete(target, "vm");
      return POLL_MS;
    }
    if (row.replaceFailedVm && vm?.provisioningState !== "Deleting") {
      this.deps.sql.exec("UPDATE computer SET replace_failed_vm = 0 WHERE id = 1");
    }
    if (vm?.provisioningState === "Deleting") return POLL_MS;
    if (!vm) {
      const osDisk = this.ours(row, await cloud.get(target, "osDisk"), "OS disk", { allowUntagged: true });
      if (osDisk && !row.osInitialized) {
        // An OS disk that never booted a host (a first boot that failed):
        // it is not worth keeping, and attaching it would boot nothing.
        if (osDisk.provisioningState !== "Deleting") await cloud.delete(target, "osDisk");
        return POLL_MS;
      }
      // No OS disk: the one the PUT creates has booted no host yet, whatever the one before it had (a computer deleted and created again).
      if (!osDisk && row.osInitialized) this.deps.sql.exec("UPDATE computer SET os_initialized = 0 WHERE id = 1");
      try {
        vm = osDisk
          ? await cloud.putVm(target, { size: row.size, zone: row.zone, mode: "attach", sshPublicKey: row.sshPublicKey, ...(ciDisk ? { ciDisk } : {}) })
          : await cloud.putVm(target, {
              size: row.size,
              zone: row.zone,
              mode: "create",
              sshPublicKey: row.sshPublicKey,
              gatewayUrl: this.deps.gatewayUrl(org),
              hostToken: await this.deps.hostToken(org),
              ...(ciDisk ? { ciDisk } : {}),
            });
      } catch (error) {
        // Refused outright for capacity or quota (a zone's capacity is more often a VM that ends up Failed, below).
        if (!(error instanceof CloudError) || !isCapacity(error.code, error.message)) throw error;
        if (this.fallBack(row, error.message, { nextSize: isQuota(error.code, error.message) })) return POLL_MS;
        // Nowhere left: fail now, as a VM that ends Failed does, rather than retry a refusal that will not change.
        throw new Fatal("capacity", `${error.code}: ${error.message}`);
      }
    }
    const state = vm.provisioningState;
    if (state === "Failed") {
      const failure = await this.vmFailure(target);
      if (failure.capacity && this.fallBack(row, failure.text, { nextSize: failure.quota })) return POLL_MS;
      throw new Fatal(failure.capacity ? "capacity" : "internal", failure.text);
    }
    if (state !== "Succeeded") return POLL_MS;
    // The OS disk a VM PUT created carries no tags: tag it, so it is
    // recognisably this organization's while the computer is parked.
    try {
      const osDisk = await cloud.get(target, "osDisk");
      if (osDisk && !osDisk.organization) await cloud.tagOsDisk(target);
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.os_disk_tag_failed", accountId: org, message: message(error) }));
    }
    // A VM that was there before CI was turned on, or built without its disk: the alarm attaches it once ready.
    const ciPending = row.ciDiskGiB !== null && !vm.dataDiskLuns?.includes(CI_DISK_LUN);
    this.deps.sql.exec("UPDATE computer SET ci_disk_pending = ? WHERE id = 1", ciPending ? 1 : 0);
    this.ready(row);
    const attempt = readAttempt(row);
    console.log(
      JSON.stringify({
        level: "info",
        event: "computer.placed",
        accountId: org,
        state: row.state,
        size: row.size,
        zone: row.zone,
        ...(attempt ? { asked: attempt.asked, index: attempt.index, of: attempt.candidates.length } : {}),
      }),
    );
    this.deps.onReady?.();
    return ciPending ? 0 : null;
  }

  private async awaitResize(row: ComputerRow): Promise<number | null> {
    const vm = this.ours(row, await this.deps.cloud().get(this.target(row), "vm"), "VM");
    if (!vm) throw new Fatal("inconsistent", "the VM no longer exists");
    if (vm.provisioningState === "Failed") {
      const failure = await this.vmFailure(this.target(row));
      throw new Fatal(failure.capacity ? "capacity" : "internal", failure.text);
    }
    if (vm.provisioningState !== "Succeeded" || vm.vmSize !== row.size) return POLL_MS;
    this.ready(row);
    // Messages queued during the restart go now.
    this.deps.onReady?.();
    // CI was turned on during the restart: attach its disk now.
    return this.row()?.ciDiskPending ? 0 : null;
  }

  /** Each resource in order, waiting for the one before to be gone: the VM holds the NIC and disks. */
  private async teardown(row: ComputerRow, kinds: CloudResourceKind[], to: "parked" | "deleted"): Promise<number | null> {
    const cloud = this.deps.cloud();
    for (const kind of kinds) {
      const resource = this.ours(row, await cloud.get(this.target(row), kind), kind, { allowUntagged: kind === "osDisk" });
      if (!resource) continue;
      if (resource.provisioningState !== "Deleting") await cloud.delete(this.target(row), kind);
      return POLL_MS;
    }
    this.transition(row.state, to, null);
    // With its data disk gone, a computer created again may be placed in any zone.
    if (to === "deleted" && row.deleteDisk) this.deps.sql.exec("UPDATE computer SET data_used = 0 WHERE id = 1 AND state = 'deleted'");
    // No disk left: the next wake builds the computer as a new one, in any zone.
    if (to === "parked" && row.disksDropped) this.deps.sql.exec("UPDATE computer SET os_initialized = 0, data_used = 0 WHERE id = 1");
    if (to === "parked" && row.wakeAfterPark) {
      this.deps.sql.exec("UPDATE computer SET wake_after_park = 0 WHERE id = 1");
      await this.wake();
      return null;
    }
    // Parked with its disks: looked at again when they are due to go.
    return to === "parked" && !row.disksDropped ? PARKED_DISKS_KEEP_MS : null;
  }

  /**
   * A parked computer's alarm: once parked for PARKED_DISKS_KEEP_MS with its
   * disks, it parks again to delete them; before then, how long until it is.
   */
  private parkedStep(row: ComputerRow): number | null {
    if (row.disksDropped) return null;
    const due = row.updatedAt + PARKED_DISKS_KEEP_MS;
    if (this.now() < due) return due - this.now();
    this.deps.sql.exec(
      "UPDATE computer SET state = 'parking', disks_dropped = 1, attempts = 0, last_error = NULL, updated_at = ? WHERE id = 1 AND state = 'parked'",
      this.now(),
    );
    console.log(JSON.stringify({ level: "info", event: "computer.parked_disks_dropped", accountId: row.organizationId }));
    return 0;
  }

  /**
   * The CI disk in the row's zone, for a create or wake: "ready" to attach,
   * "wait" while it is being built (or a stale one in another zone goes), or
   * "skip": it could not be had, so the VM comes up without it and the alarm
   * tries again once ready (`ci_disk_pending`). Never throws.
   */
  private async ensureCiDisk(row: ComputerRow): Promise<"ready" | "wait" | "skip"> {
    try {
      const next = await this.ciDiskStep(row);
      return next === null ? "ready" : "wait";
    } catch (error) {
      console.warn(
        JSON.stringify({ level: "warn", event: "computer.ci_disk_skipped", accountId: row.organizationId, state: row.state, message: message(error) }),
      );
      return "skip";
    }
  }

  /**
   * One step towards the CI disk existing in the row's zone: null when it
   * does; otherwise how long to wait. A disk left in another zone (the row
   * fell back while it was built) is deleted and built again: it is a cache.
   * One smaller than the row's size is grown: the same PUT, a bigger size.
   */
  private async ciDiskStep(row: ComputerRow): Promise<number | null> {
    const cloud = this.deps.cloud();
    const target = this.target(row);
    let disk = this.ours(row, await cloud.get(target, "ciDisk"), "CI disk");
    if (disk?.provisioningState === "Deleting") return POLL_MS;
    if (disk?.zone && disk.zone !== row.zone) {
      await cloud.delete(target, "ciDisk");
      return POLL_MS;
    }
    const diskGiB = row.ciDiskGiB ?? CI_DISK_GIB;
    if (disk && succeeded(disk) && typeof disk.diskSizeGB === "number" && disk.diskSizeGB < diskGiB) {
      await cloud.putCiDisk(target, { diskGiB, zone: row.zone });
      console.log(JSON.stringify({ level: "info", event: "computer.ci_disk_grown", accountId: row.organizationId, from: disk.diskSizeGB, diskGiB }));
      return POLL_MS;
    }
    disk ??= await cloud.putCiDisk(target, { diskGiB, zone: row.zone });
    return succeeded(disk) ? null : POLL_MS;
  }

  /**
   * A running computer whose CI disk is not attached yet (`ci_disk_pending`):
   * build the disk, then hot-attach it to the VM (Azure attaches a data disk
   * to a running VM; the host mounts it when it appears). Like `moveTags`,
   * failures back off and then stop, never failing the computer; the next
   * wake or `enableCiDisk` tries again.
   */
  private async attachCiDisk(row: ComputerRow): Promise<void> {
    let next: number | null;
    try {
      next = await this.ciDiskStep(row);
      if (next === null) {
        const cloud = this.deps.cloud();
        const vm = this.ours(row, await cloud.get(this.target(row), "vm"), "VM");
        if (!vm) throw new Fatal("inconsistent", "the VM no longer exists");
        if (vm.provisioningState !== "Succeeded") next = POLL_MS;
        else if (vm.dataDiskLuns?.includes(CI_DISK_LUN)) {
          this.deps.sql.exec("UPDATE computer SET ci_disk_pending = 0, attempts = 0, updated_at = ? WHERE id = 1 AND state = 'ready'", this.now());
          console.log(JSON.stringify({ level: "info", event: "computer.ci_disk_attached", accountId: row.organizationId, diskGiB: row.ciDiskGiB }));
        } else {
          await cloud.attachCiDisk(this.target(row));
          next = POLL_MS;
        }
      }
    } catch (error) {
      const attempts = row.attempts + 1;
      const fatal = error instanceof Fatal || error instanceof ComputersNotConfigured || (error instanceof CloudError && !error.retryable);
      console.error(
        JSON.stringify({ level: "error", event: "computer.ci_disk_failed", accountId: row.organizationId, attempts, fatal, message: message(error) }),
      );
      const giveUp = fatal || attempts >= MAX_ATTEMPTS;
      // Giving up drops the flag, so other alarms do not try again; the next wake or enable does.
      this.deps.sql.exec("UPDATE computer SET attempts = ?, ci_disk_pending = ? WHERE id = 1", giveUp ? 0 : attempts, giveUp ? 0 : 1);
      if (giveUp) return;
      next = backoffMs(attempts);
    }
    if (next !== null) await this.deps.setAlarm(this.now() + next);
  }

  /** A resource under our name that another organization's tag claims is not ours to change. */
  private ours(
    row: ComputerRow,
    resource: CloudResource | null,
    what: string,
    options: { allowUntagged?: boolean } = {},
  ): CloudResource | null {
    if (!resource) return null;
    const owner = resource.organization;
    if (owner === ownerTag(row.organizationId) || (!owner && options.allowUntagged)) return resource;
    // Claimed from the warm pool, tags not moved yet.
    if (owner === POOL_TAG && row.tagsPending) return resource;
    throw new Fatal("inconsistent", `${what} is tagged for ${owner ?? "no organization"}, not ${ownerTag(row.organizationId)}`);
  }

  /**
   * The row's placement has no capacity: move the row to the attempt's next
   * one, and let the next steps rebuild the VM there (the failed VM is
   * replaced; `clearZone` when the zone changed). With `nextSize` (a quota,
   * which is the region's) the size's other zones are passed over. False
   * when there is none left, and the capacity error stands.
   */
  private fallBack(row: ComputerRow, reason: string, options: { nextSize?: boolean } = {}): boolean {
    // The row as it is now: a delete may have come in while the cloud answered.
    const current = this.row();
    if (!current || current.state !== row.state || current.attempt !== row.attempt) return false;
    const attempt = readAttempt(row);
    const from = { size: row.size, zone: row.zone };
    const index = attempt ? attempt.candidates.findIndex((each, at) => at > attempt.index && !(options.nextSize && each.size === row.size)) : -1;
    const to = attempt?.candidates[index];
    if (!attempt || !to) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "computer.capacity_exhausted",
          accountId: row.organizationId,
          state: row.state,
          ...from,
          tried: attempt ? attempt.candidates.length : 1,
          message: reason,
        }),
      );
      return false;
    }
    this.deps.sql.exec(
      `UPDATE computer SET size = ?, zone = ?, attempt = ?, replace_failed_vm = 1, attempts = 0, last_error = ?, updated_at = ?
       WHERE id = 1 AND state = ?`,
      to.size,
      to.zone,
      writeAttempt({ ...attempt, index }),
      reason,
      this.now(),
      row.state,
    );
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "computer.capacity_fallback",
        accountId: row.organizationId,
        state: row.state,
        from,
        to,
        index,
        of: attempt.candidates.length,
        message: reason,
      }),
    );
    return true;
  }

  /**
   * The data disk is in another zone than the row's (the row fell back):
   * the VM and OS disk built on it go, then the disk itself, so the next
   * steps create all three in the row's zone. Never a disk a host has used.
   */
  private async clearZone(row: ComputerRow, disk: CloudResource): Promise<number> {
    if (row.dataUsed) throw new Fatal("inconsistent", `the data disk is in zone ${disk.zone}, the computer in zone ${row.zone}`);
    const cloud = this.deps.cloud();
    const target = this.target(row);
    for (const kind of ["vm", "osDisk"] as const) {
      const resource = this.ours(row, await cloud.get(target, kind), kind, { allowUntagged: kind === "osDisk" });
      if (!resource) continue;
      if (resource.provisioningState !== "Deleting") await cloud.delete(target, kind);
      return POLL_MS;
    }
    if (disk.provisioningState !== "Deleting") await cloud.delete(target, "dataDisk");
    return POLL_MS;
  }

  /** Why the VM ended Failed, and whether for capacity; the cloud's code leads the text, for whoever reads the log. */
  private async vmFailure(target: CloudTarget): Promise<{ text: string; capacity: boolean; quota: boolean }> {
    try {
      const vm = await this.deps.cloud().get(target, "vm", { instanceView: true });
      if (vm?.failure) {
        const code = vm.failureCode && !vm.failure.includes(vm.failureCode) ? `${vm.failureCode}: ` : "";
        return {
          text: `VM provisioning failed: ${code}${vm.failure}`,
          capacity: isCapacity(vm.failureCode, vm.failure),
          quota: isQuota(vm.failureCode, vm.failure),
        };
      }
    } catch (error) {
      // Throttled or unreachable: ask again, since the reason decides whether another placement is tried.
      if (error instanceof CloudError && error.retryable) throw error;
      // Otherwise the plain message below is enough.
    }
    return { text: "VM provisioning failed", capacity: false, quota: false };
  }

  /** Built, woken or resized: ready, and its size is the one to try first next time. */
  private ready(row: ComputerRow): void {
    this.deps.sql.exec(
      "UPDATE computer SET state = 'ready', last_error = NULL, preferred_size = size, updated_at = ? WHERE id = 1 AND state = ?",
      this.now(),
      row.state,
    );
  }

  /** Any state but `failed`, which `fail` writes with its reason. */
  private transition(from: ComputerState, to: Exclude<ComputerState, "failed">, error: string | null): void {
    this.deps.sql.exec(
      "UPDATE computer SET state = ?, last_error = ?, failure_code = NULL, updated_at = ? WHERE id = 1 AND state = ?",
      to,
      error,
      this.now(),
      from,
    );
  }

  /** The computer stops here until someone asks for it again: the reason is stored with the state, and said once. */
  private fail(row: ComputerRow, code: FailureCode, text: string, attempts: number): void {
    const written = this.deps.sql.exec(
      "UPDATE computer SET state = 'failed', last_error = ?, failure_code = ?, updated_at = ? WHERE id = 1 AND state = ?",
      text,
      code,
      this.now(),
      row.state,
    );
    // The row moved on while the step ran (a delete came in): nothing failed.
    if (!written.rowsWritten) return;
    console.error(
      JSON.stringify({ level: "error", event: "computer.failed", accountId: row.organizationId, code, from: row.state, attempts, message: text }),
    );
  }
}

function succeeded(resource: CloudResource): boolean {
  return resource.provisioningState === "Succeeded";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A fresh RSA public key in OpenSSH format; the private key is never exported. */
export async function throwawaySshPublicKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    false,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return sshRsaPublicKey(base64UrlToBytes(jwk.e ?? ""), base64UrlToBytes(jwk.n ?? ""));
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** RFC 4253 `ssh-rsa` key blob from the exponent and modulus. */
export function sshRsaPublicKey(exponent: Uint8Array, modulus: Uint8Array): string {
  const field = (bytes: Uint8Array) => {
    const out = new Uint8Array(4 + bytes.length);
    new DataView(out.buffer).setUint32(0, bytes.length);
    out.set(bytes, 4);
    return out;
  };
  const mpint = (bytes: Uint8Array) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const trimmed = bytes.slice(start);
    return field((trimmed[0] ?? 0) & 0x80 ? Uint8Array.of(0, ...trimmed) : trimmed);
  };
  const parts = [field(new TextEncoder().encode("ssh-rsa")), mpint(exponent), mpint(modulus)];
  const blob = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    blob.set(part, offset);
    offset += part.length;
  }
  let binary = "";
  for (const byte of blob) binary += String.fromCharCode(byte);
  return `ssh-rsa ${btoa(binary)} opencomputer-unused`;
}
