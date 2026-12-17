// A fake Org for the tests of the tools of areas and work (design 025 section
// 8.10): it records every call and answers what the test says, so a tool is
// tested against the client interface (org.ts) and no route.
//
// Invariant: a method the test gave no answer for answers an empty value, as
// Org does for a mutation that returns nothing.

import type { PartSpec } from '../protocol.js';
import type { Org } from './org.js';
import type { Parts } from './part.js';
import type { CalvinTool } from './tool.js';

export const AR = 'ar_0000000000000001';
export const WK = 'wk_0000000000000001';
export const CS = 'cs_0000000000000001';
/** Wed 16 Dec 2026 14:05 UTC. */
export const NOW = Date.UTC(2026, 11, 16, 14, 5);

export const AREA: PartSpec = { part: 'area', areaId: AR, areaName: 'Billing', heldTo: 'Invoices go out on the 1st' };
export const WORK: PartSpec = { part: 'work', areaId: AR, areaName: 'Billing', workId: WK, title: 'Fix the rounding' };
export const HELPER: PartSpec = { part: 'helper', areaId: AR, areaName: 'Billing', workId: WK, title: 'Fix the rounding', parent: CS };

export type OrgCall = { method: keyof Org; args: unknown[] };

/** An `Org` that records its calls; `answers` gives a method's reply, or throws its refusal. */
export function fakeOrg(answers: Partial<{ [K in keyof Org]: (...args: Parameters<Org[K]>) => unknown }> = {}): { org: Org; calls: OrgCall[] } {
  const calls: OrgCall[] = [];
  const org = new Proxy({} as Org, {
    get: (_, method: string) => async (...args: unknown[]) => {
      calls.push({ method: method as keyof Org, args });
      const answer = (answers as Record<string, ((...a: unknown[]) => unknown) | undefined>)[method];
      return answer ? answer(...args) : method === 'notes' ? { rev: 0, text: '', spans: [] } : {};
    },
  });
  return { org, calls };
}

/** The `Parts` of a session of `spec` (null: none) over a fake Org, in Lisbon at `NOW`, in the turn `turn_1`. */
export function fakeParts(spec: PartSpec | null, answers: Parameters<typeof fakeOrg>[0] = {}, o: { turn?: string | null; slack?: boolean } = {}) {
  const { org, calls } = fakeOrg(answers);
  const p: Parts = { org, spec: () => spec, sid: () => CS, turn: () => (o.turn === null ? undefined : (o.turn ?? 'turn_1')), slack: () => !!o.slack, now: () => NOW, person: { zone: 'Europe/Lisbon', name: 'Sam' } };
  return { p, calls };
}

export const byName = (tools: CalvinTool[]) => Object.fromEntries(tools.map((t) => [t.name, t])) as Record<string, CalvinTool>;
export const CALL = { id: 'toolu_1' };
