// The oc-ci service (work 168): GitHub Actions jobs in Cloud Hypervisor clones
// of a golden image, on computers that opted in (/etc/opencomputer/ci.enabled).
// Runs as user oc-ci in ci.slice (deploy/vm/limits.sh); started by
// oc-ci.service (deploy/vm/ci-runner.sh). Root work goes through one helper
// (deploy/vm/ci-vm.sh) by sudo.
//
//   tsx src/ci/main.ts serve | status | health | drain [--timeout N] [--cancel]
//                      | assign <jobId> <size> (JIT config on stdin) | reap
//
//   serve   reap everything (nothing is live yet), stage the golden image in RAM,
//           the control socket (control.ts), the reaper every 60 s;
//           SIGTERM: drain with cancel (every clone torn down), then exit
//   status  the running service's status as JSON
//   health  ready or not, as JSON; exit 1 when not ready
//   drain   stop taking jobs; exit 0 once every clone is gone (--cancel stops them)
//   assign  hand a job to the running service, by hand, until the host does (PR 4)
//   reap    one pass of the reaper as if nothing were live (only while the service is stopped)
//
// Settings: config.ts (env, from /etc/opencomputer/ci.env).

import { existsSync, readFileSync } from 'node:fs';
import { CI_SIZES, isCiSize, askCi } from '../ci-protocol.js';
import { ENABLE_MARKER, loadCiConfig } from './config.js';
import { serveControl } from './control.js';
import { exec } from './exec.js';
import { ciLog as log, errMsg } from './log.js';
import { reap, reapAll } from './reaper.js';
import { CiService } from './service.js';

const env = process.env;
const [cmd, ...args] = process.argv.slice(2);

/** A group's id from /etc/group, for the control socket. */
const gidOf = (name: string) => {
  try {
    const line = readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith(`${name}:`));
    const gid = Number(line?.split(':')[2]);
    return Number.isInteger(gid) ? gid : undefined;
  } catch {
    return undefined;
  }
};

function loaded() {
  const l = loadCiConfig(env);
  for (const w of l.warnings) log('warn', 'config', { warning: w });
  return l.config;
}

const reapLogged = (r: { removed: string[]; errors: string[] }) => {
  if (r.removed.length) log('info', 'reaper.removed', { removed: r.removed });
  for (const e of r.errors) log('warn', 'reaper.error', { error: e });
};

async function serve(): Promise<number | undefined> {
  if (!existsSync(ENABLE_MARKER)) return log('info', 'service.off', { reason: `no ${ENABLE_MARKER}` }), 0;
  const config = loaded();
  reapLogged(await reapAll(config, exec));
  const s = new CiService({ config, exec, log });
  await s.reload();
  const server = serveControl(config.control, s, log, gidOf(config.group));
  const st = s.status();
  log('info', 'service.started', { control: config.control, guaranteedSlots: st.guaranteedSlots, burstSlots: st.burstSlots, ready: st.ready, reason: st.reason, golden: st.golden, sizes: st.sizes });
  const tick = setInterval(() => {
    if (!s.ready && !s.draining) void s.reload();
    void reap(config, exec, () => s.live()).then(reapLogged, (e) => log('warn', 'reaper.error', { error: errMsg(e) }));
  }, 60_000);
  let stopping = false;
  process.on('SIGTERM', () => {
    if (stopping) return;
    stopping = true;
    clearInterval(tick);
    // Inside the unit's TimeoutStopSec: teardown is a VM stop and a namespace delete per clone.
    void s.drain(80_000, true).then((all) => {
      if (!all) log('warn', 'service.stop', { note: 'clones still up at stop; the next start reaps them' });
      server.close();
      process.exit(0);
    });
  });
  return undefined;
}

const control = () => env.OC_CI_CONTROL?.trim() || undefined;

async function main(): Promise<number | undefined> {
  switch (cmd) {
    case 'serve':
      return serve();
    case 'status':
    case 'health': {
      const r = await askCi({ op: cmd }, control(), 5000).catch((e) => ({ ok: false as const, error: `oc-ci not reachable: ${errMsg(e)}` }));
      console.log(JSON.stringify(r, null, cmd === 'status' ? 2 : 0));
      return r.ok && (cmd === 'status' || (r as { ready?: boolean }).ready) ? 0 : 1;
    }
    case 'drain': {
      const i = args.indexOf('--timeout');
      const timeoutSec = i >= 0 ? Number(args[i + 1]) : 25;
      const r = await askCi({ op: 'drain', timeoutSec, cancel: args.includes('--cancel') }, control(), (timeoutSec + 5) * 1000);
      console.log(JSON.stringify(r));
      return r.ok && r.drained ? 0 : 1;
    }
    case 'assign': {
      const [jobId, size] = args;
      if (!jobId || !isCiSize(size)) {
        console.error(`usage: main.ts assign <jobId> <${Object.keys(CI_SIZES).join('|')}> < jitconfig`);
        return 64;
      }
      const jitConfig = readFileSync(0, 'utf8').trim();
      const r = await askCi({ op: 'assign', jobId, size, jitConfig }, control());
      console.log(JSON.stringify(r));
      return r.ok ? 0 : 1;
    }
    case 'reap': {
      if (await askCi({ op: 'health' }, control(), 2000).then(() => true, () => false)) {
        console.error('oc-ci is running and its reaper with it; stop it first (systemctl stop oc-ci)');
        return 1;
      }
      const r = await reapAll(loaded(), exec);
      for (const x of r.removed) console.log(`removed ${x}`);
      for (const e of r.errors) console.error(e);
      return r.errors.length ? 1 : 0;
    }
    default:
      console.error('usage: main.ts serve | status | health | drain [--timeout N] [--cancel] | assign <jobId> <size> | reap');
      return 64;
  }
}

main().then(
  (code) => code !== undefined && process.exit(code),
  (e) => {
    console.error(`oc-ci ${cmd}: ${errMsg(e)}`);
    process.exit(1);
  },
);
