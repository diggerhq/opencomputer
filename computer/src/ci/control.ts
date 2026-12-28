// The oc-ci service's control socket (work 168): one JSON line in, one out, per
// connection (ci-protocol.ts). The host agent will ask here (work 168 PR 4);
// today `main.ts status | assign | drain` does, by hand.
//
// Invariants:
// - The socket is 0660 and its directory's group is the host's (`sp-host`, set
//   by the unit's ExecStartPre), so only root, oc-ci and the host reach it;
//   file permissions are the whole check (Node has no SO_PEERCRED).
// - Every request is validated here; an error answers `{ok:false, error, code}`
//   and nothing is thrown at the asker.
// - No answer and no log line carries a JIT config.

import { chmodSync, chownSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { type CiResponse, CI_SIZES, JOB_ID, MAX_JIT_CONFIG, isCiSize, isRejectMessage } from '../ci-protocol.js';
import { readLine } from '../offload-protocol.js';
import { type Logger, errMsg } from './log.js';
import { type CiService, Refused } from './service.js';

type Req = { op?: unknown; jobId?: unknown; size?: unknown; jitConfig?: unknown; reject?: unknown; timeoutSec?: unknown; cancel?: unknown };

const bad = (error: string): CiResponse => ({ ok: false, error, code: 'bad-request' });

export async function handle(req: Req, s: CiService, log: Logger): Promise<CiResponse> {
  try {
    switch (req?.op) {
      case 'health': {
        const st = s.status();
        return { ok: true, ready: st.ready, reason: st.reason, freeSlots: st.freeSlots, sizes: st.sizes };
      }
      case 'status':
        return { ok: true, ...s.status() };
      case 'assign': {
        const { jobId, size, jitConfig, reject } = req;
        if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) return bad('assign needs a jobId of 1-128 [A-Za-z0-9._:-]');
        if (!isCiSize(size)) return bad(`assign needs a size, one of ${Object.keys(CI_SIZES).join(', ')}`);
        if (typeof jitConfig !== 'string' || !jitConfig || jitConfig.length > MAX_JIT_CONFIG || !/^[A-Za-z0-9+/=_-]+$/.test(jitConfig)) {
          return bad('assign needs a jitConfig (the encoded JIT runner config)');
        }
        if (reject !== undefined && !isRejectMessage(reject)) return bad('assign reject is the reason: printable text, at most 2000 characters');
        return { ok: true, ...s.assign(jobId, size, jitConfig, reject) };
      }
      case 'drain': {
        const sec = typeof req.timeoutSec === 'number' && Number.isFinite(req.timeoutSec) ? Math.min(Math.max(req.timeoutSec, 0), 3600) : 25;
        return { ok: true, drained: await s.drain(sec * 1000, req.cancel === true) };
      }
      default:
        return bad(`unknown op ${String(req?.op)}`);
    }
  } catch (e) {
    if (e instanceof Refused) return { ok: false, error: e.message, code: e.code };
    log('warn', 'control.error', { op: String(req?.op), error: errMsg(e) });
    return { ok: false, error: errMsg(e) };
  }
}

/** Listen on `socket`; `gid`: the host's group, given to the socket and its directory when they lack it. */
export function serveControl(socket: string, s: CiService, log: Logger, gid?: number): net.Server {
  rmSync(socket, { force: true });
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    readLine(sock).then(
      async (req) => sock.end(`${JSON.stringify(await handle(req as Req, s, log))}\n`),
      (e) => sock.end(`${JSON.stringify(bad(errMsg(e)))}\n`),
    );
  });
  server.listen(socket, () => {
    chmodSync(socket, 0o660);
    if (gid === undefined) return;
    try {
      for (const p of [path.dirname(socket), socket]) if (statSync(p).gid !== gid) chownSync(p, -1, gid);
    } catch (e) {
      log('warn', 'control.group', { gid, error: errMsg(e) });
    }
  });
  return server;
}
