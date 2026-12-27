// The host's telemetry (work 054, "Pipeline"): its own emitter, the runners'
// batches relayed after re-validation, and the disk spool shipped to the
// collector. Off until it has the collector's URL (SP_TELEMETRY_URL, or a
// `welcome`'s): then everything is still validated and discarded.
//
//   <SP_DATA>/state/telemetry/spool/        the spool (telemetry-spool.ts), on the data volume so it outlives a reboot
//   <SP_DATA>/state/telemetry/credential    the latest credential from a `welcome`, which wins over host.env's
//   <SP_DATA>/state/telemetry/url           the collector URL a `welcome` brought, for a host.env without one: the next start spools
//                                           from its first event, not from its `welcome` (a busy host lost `host.release_runners`)
//
// Invariants: nothing here throws into the host; every record that will not
// leave is counted and reported as `telemetry.dropped`. Only runner events
// are relayed from a runner socket. The credential is never logged.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Batch, createTelemetry, type Telemetry } from '../telemetry/emitter.js';
import type { Dimensions, DropReason } from '../telemetry/envelope.js';
import { type Shipper, startShipper } from './telemetry-ship.js';
import { Spool } from './telemetry-spool.js';
import { checkEvent, checkTurn } from '../telemetry/validate.js';
import type { WorkspaceObserver } from '../workspaces/index.js';
import type { SandboxRecord } from './sandbox/records.js';
import type { AddTimes } from './sandbox/workspace.js';

export interface HostTelemetryOptions {
  dataDir: string;
  /** Collector base URL (SP_TELEMETRY_URL). Unset: telemetry off. */
  url?: string;
  /** Signed credential from host.env (SP_TELEMETRY_CREDENTIAL). */
  credential?: string;
  version: string;
  region: string;
  /** Stamped on every host event; `host_id` is updated on a pool assignment. */
  base: Dimensions;
  /** Emitter flush and spool seal period. */
  intervalMs?: number;
}

export interface HostTelemetry {
  t: Telemetry;
  /** A runner's `{ t: 'telemetry', batch }`: re-validate, then spool. */
  relay(batch: unknown): void;
  /** A renewed credential from the gateway's `welcome`, and the collector URL if host.env had none. */
  renew(credential: string, url?: string): void;
  readonly spooledBytes: number;
  /** Records dropped since start, any reason, any stage. */
  readonly dropped: number;
  /** SIGTERM: flush, seal, and try to send for at most `ms`. */
  close(ms: number): Promise<void>;
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function startHostTelemetry(o: HostTelemetryOptions): HostTelemetry {
  // Under state/, which the host user owns (identity.json lives there); <SP_DATA> itself may be root's.
  const dir = path.join(o.dataDir, 'state', 'telemetry');
  const credentialFile = path.join(dir, 'credential');
  const urlFile = path.join(dir, 'url');
  let credential = readState(credentialFile) ?? (o.credential || undefined);
  const pending: Partial<Record<DropReason, number>> = {};
  let extra = 0;
  const drop = (reason: DropReason, n: number) => {
    if (n <= 0) return;
    pending[reason] = (pending[reason] ?? 0) + n;
    extra += n;
  };

  let shipper: Shipper | undefined;
  let spool: Spool | undefined;
  const isUrl = (v: string | undefined): v is string => !!v && /^https?:\/\//.test(v);
  // Sending starts with host.env's URL, else the saved one, else later with the one a `welcome` brings.
  // host.env's is fixed for the process; without it the latest `welcome`'s wins, so a moved collector
  // (or a damaged file) costs no restart.
  let savedUrl = readState(urlFile);
  let url = o.url || (isUrl(savedUrl) ? savedUrl : undefined);
  const enable = () => {
    if (spool) return;
    spool = new Spool({ dir: path.join(dir, 'spool'), onDrop: drop, onFull: () => shipper?.kick() });
    shipper = startShipper({ spool, url: () => url ?? '', credential: () => credential, intervalMs: o.intervalMs });
  };
  try {
    if (url) enable();
  } catch {
    // Stays off until a `welcome`.
  }

  const t = createTelemetry({
    service: 'host',
    version: o.version,
    region: o.region,
    base: o.base,
    send: (b: Batch) => spool?.append(b),
  });
  const flush = () => {
    for (const [reason, count] of Object.entries(pending) as [DropReason, number][]) {
      delete pending[reason];
      t.emit('telemetry.dropped', { data: { reason, count } });
    }
    return t.flush();
  };
  const timer = setInterval(() => void flush(), o.intervalMs ?? 2000);
  timer.unref();

  /** Keep `value` for the next start. A failed write costs only that: this process has it in memory. */
  const save = (file: string, value: string) => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, `${value}\n`, { mode: 0o600 });
    } catch {
      // The next `welcome` brings it again.
    }
  };

  return {
    t,
    relay(batch) {
      try {
        if (!isPlain(batch)) return drop('invalid', 1);
        const raw = { events: Array.isArray(batch.events) ? batch.events : [], turns: Array.isArray(batch.turns) ? batch.turns : [] };
        const out: Batch = { events: [], turns: [] };
        for (const e of raw.events) {
          const c = checkEvent(e);
          if (c.ok && c.value.service_name === 'runner') out.events.push(c.value);
          else drop('invalid', 1);
        }
        for (const r of raw.turns) {
          const c = checkTurn(r);
          // The runner can't know the host's version; the row carries it from here.
          if (c.ok) out.turns.push({ ...c.value, host_version: c.value.host_version || o.version });
          else drop('invalid', 1);
        }
        spool?.append(out);
      } catch {
        drop('invalid', 1);
      }
    },
    renew(next, fromWelcome) {
      if (isUrl(fromWelcome)) {
        if (!o.url) url = fromWelcome;
        try {
          enable();
        } catch {
          // Stays off until a restart.
        }
        if (fromWelcome !== savedUrl) save(urlFile, (savedUrl = fromWelcome));
      }
      if (!next || next === credential) return;
      credential = next;
      save(credentialFile, next);
    },
    get spooledBytes() {
      return spool?.spooledBytes ?? 0;
    },
    get dropped() {
      return extra + Object.values(t.dropped).reduce((a, b) => a + (b ?? 0), 0);
    },
    async close(ms) {
      clearInterval(timer);
      await flush();
      spool?.seal();
      await shipper?.drain(ms);
    },
  };
}

/** `fork.done`'s data for a thread whose worktrees were made in its container (sandbox/workspace.ts `prepare`). */
export const forkData = ({ record, times: t }: { record: Pick<SandboxRecord, 'repos'>; times: AddTimes }) => ({
  repos: Object.keys(record.repos ?? {}).length, add_ms: t.addMs, stale: t.stale, fetch_failed: t.fetchFailed,
  refresh_wait_ms: t.waitMs, refresh_late: t.late, refresh_age_ms: t.refreshAgeMs,
});

/** Workspace timings as `fork.repo`, `housekeeping.fetch` and `workspace.refreshed`; `context` gives the fields of the delivery a fork is for. */
export function workspaceTelemetry(tm: Telemetry, context: () => Dimensions | undefined): WorkspaceObserver {
  return {
    repoForked: (x) =>
      tm.emit('fork.repo', { ...context(), duration_ms: x.ms, outcome: 'completed', data: { repo: x.repo, fetch_ms: x.fetchMs,
        worktree_ms: x.worktreeMs, lock_wait_ms: x.lockWaitMs, fetch_skipped: x.fetchSkipped, fetch_error_type: x.fetchError } }),
    repoFetched: (x) =>
      tm.emit('housekeeping.fetch', { duration_ms: x.ms, outcome: x.fetchError ? 'failed' : 'completed',
        error_type: x.fetchError === 'timeout' ? 'timeout' : x.fetchError ? 'git_fetch' : undefined,
        data: { repo: x.repo, fast_forwarded: x.fastForwarded, trigger: x.trigger } }),
    clonesRefreshed: (x) =>
      tm.emit('workspace.refreshed', { person_id: x.person, duration_ms: x.ms, outcome: x.result === 'failed' ? 'failed' : 'completed',
        error_type: x.result === 'failed' ? 'git_fetch' : undefined,
        data: { result: x.result, repos: x.repos, fresh: x.fresh, fetched: x.fetched, failed: x.failed, slowest_ms: x.slowestMs, queued_ms: x.queuedMs, missing: x.missing } }),
  };
}

function readState(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}
