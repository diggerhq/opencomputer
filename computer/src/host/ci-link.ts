// The host's side of CI runners (work 168 PR 4): the gateway's `ci-*` frames
// (contracts/host/frames.ts) passed to oc-ci's control socket (ci-protocol.ts), each
// answered with one `ci-result`, and the gateway's `ci-marker` handed to root
// as the file deploy/vm/ci-runner.sh `apply` reads (`on` or `off`).
//
// Invariants:
// - Every `ci-assign`, `ci-status` and `ci-drain` gets exactly one `ci-result`
//   with its id; an oc-ci that does not answer (CI off here, the service
//   restarting) is `unavailable`, never a throw.
// - The JIT config goes to the socket and nowhere else.
// - The want file is written only when the wanted state changes (and once per
//   start), so a reconnect does not re-run `apply`.

import type { CiRequest, CiResponse } from '../ci-protocol.js';
import type { CiStatus, GatewayToHost, HostToGateway } from '../gateway-protocol.js';

type CiResult = Extract<HostToGateway, { t: 'ci-result' }>;

export interface CiLinkDeps {
  /** One request to oc-ci (ci-protocol.ts `askCi`). */
  ask: (req: CiRequest) => Promise<CiResponse>;
  send: (m: CiResult) => void;
  /** Write `on` or `off` where root's oc-ci-want.path watches. */
  want: (state: 'on' | 'off') => void;
  warn?: (message: string) => void;
}

export interface CiLink {
  /** True when `m` was a CI frame (handled here). */
  onGateway(m: GatewayToHost): boolean;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ciLink(d: CiLinkDeps): CiLink {
  let wanted: 'on' | 'off' | undefined;

  const answer = async (id: string, req: CiRequest, read: (r: Extract<CiResponse, { ok: true }>) => Partial<CiResult>) => {
    let out: CiResult;
    try {
      const r = await d.ask(req);
      if (r.ok) out = { t: 'ci-result', id, ok: true, ...read(r as Extract<CiResponse, { ok: true }>) };
      else {
        const refused = r as Extract<CiResponse, { ok: false }>;
        out = { t: 'ci-result', id, ok: false, error: refused.error, ...(refused.code ? { code: refused.code } : {}) };
      }
    } catch (e) {
      out = { t: 'ci-result', id, ok: false, code: 'unavailable', error: `oc-ci is not reachable: ${errText(e)}` };
    }
    d.send(out);
  };

  return {
    onGateway(m) {
      switch (m.t) {
        case 'ci-assign': {
          const req: CiRequest = { op: 'assign', jobId: m.jobId, size: m.size, jitConfig: m.jitConfig, ...(m.reject !== undefined ? { reject: m.reject } : {}) };
          void answer(m.id, req, (r) => (typeof r.index === 'number' ? { index: r.index } : {}));
          return true;
        }
        case 'ci-status':
          void answer(m.id, { op: 'status' }, (r) => {
            const { ok: _ok, ...status } = r;
            return { status: status as CiStatus };
          });
          return true;
        case 'ci-drain':
          void answer(m.id, { op: 'drain', ...(m.cancel ? { cancel: true } : {}) }, (r) => ({ drained: r.drained === true }));
          return true;
        case 'ci-marker': {
          const state = m.enabled ? 'on' : 'off';
          if (state === wanted) return true;
          try {
            d.want(state);
            wanted = state;
          } catch (e) {
            d.warn?.(`ci-marker ${state} not written: ${errText(e)}`);
          }
          return true;
        }
        default:
          return false;
      }
    },
  };
}
