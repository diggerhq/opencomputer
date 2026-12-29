import type { SpareProcess } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { Spare } from './spare.js';

function fake() {
  let exit!: () => void;
  const p = { closed: false, exited: new Promise<void>((r) => (exit = r)), close: () => void (p.closed = true) };
  return { p: p as unknown as SpareProcess & { closed: boolean }, exit };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('Spare', () => {
  it('closes a process that finishes starting after it was replaced', async () => {
    const a = fake();
    const b = fake();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    const spare = new Spare(async () => (n++ === 0 ? (await gate, a.p) : b.p), { changed: () => {}, died: () => {} });
    spare.warm('k1');
    spare.warm('k2');
    await tick();
    release();
    await tick();
    expect(a.p.closed).toBe(true);
    expect(spare.take()).toBe(b.p);
  });
});
