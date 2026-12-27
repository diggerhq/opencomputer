// What the host makes of a model proxy event before it emits it (model-access.ts `proxyEventFields`).

import { describe, expect, it } from 'vitest';
import { type Batch, createTelemetry } from '../telemetry/emitter.js';
import { proxyEventFields } from './model-access.js';

async function emitted(e: Parameters<typeof proxyEventFields>[0]) {
  const sent: Batch[] = [];
  const t = createTelemetry({ service: 'host', version: 'abc123', region: 'local', send: (b) => void sent.push(b) });
  const f = proxyEventFields(e);
  if (f) t.emit(e.name as never, f as never, e.at);
  await t.flush();
  return { events: sent.flatMap((b) => b.events), dropped: t.dropped };
}

describe('proxyEventFields', () => {
  it("a spare's binding crosses the boundary: no session key, `spare` in its data", async () => {
    const { events, dropped } = await emitted({ name: 'model.binding', at: 1_800_000_000_000, session_key: 'spare/r-1', profile: 'claude', data: { action: 'bind', caller: 'c1', mode: 'profile', key: 'k1' } });
    expect(dropped).toEqual({});
    expect(events).toHaveLength(1);
    expect(events[0].session_key).toBeUndefined();
    expect(events[0].data).toEqual({ action: 'bind', caller: 'c1', mode: 'profile', key: 'k1', spare: true });
  });

  it("a session's binding keeps its key and says nothing of spares", async () => {
    const { events } = await emitted({ name: 'model.binding', at: 1_800_000_000_000, session_key: 'cs_4k7m2p9q3r8s5t6v', data: { action: 'release', caller: 'c1' } });
    expect(events[0].session_key).toBe('cs_4k7m2p9q3r8s5t6v');
    expect(events[0].data).toEqual({ action: 'release', caller: 'c1' });
  });

  it('an event the host does not relay is none', () => {
    expect(proxyEventFields({ name: 'model.secret', at: 0 })).toBeUndefined();
  });
});
