import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appended, PART_RULE, PART_TEXTS, partText, SHARED_LINES } from './part-rules.js';
import { PromptGuard } from './prompt-guard.js';
import { APP_APPEND, CANARY, SYSTEM_APPEND, surfaceText } from './system-prompt.js';

const HASH = '307f104444d4bc1d81e5fd558ff89fd4a7afd2d39aa9637271805ea52d811c1a';
const WS = '\n\n# Workspace instructions\n\nUse pnpm.\n';

describe('a session with no part', () => {
  it('SYSTEM_APPEND is the text it was before parts, byte for byte', () => {
    // The hash of SYSTEM_APPEND at origin/areas-work c4f19a47: a change to Slack's text must be deliberate.
    expect(createHash('sha256').update(SYSTEM_APPEND).digest('hex')).toBe(HASH);
  });

  it('is appended what it was: nothing set without a workspace prompt, SYSTEM_APPEND and the workspace with one', () => {
    for (const of of [undefined, null, { part: null, slack: true }, { part: null, slack: false }]) {
      expect(appended(of)).toBeUndefined();
      expect(appended(of, WS)).toBe(SYSTEM_APPEND + WS);
    }
  });
});

describe('a session with a part', () => {
  it.each(['area', 'work', 'helper'] as const)('%s: the surface text, then the part rule and shared lines, then the workspace', (part) => {
    const text = appended({ part, slack: true }, WS)!;
    expect(text).toBe(SYSTEM_APPEND + partText(part) + WS);
    const at = [SYSTEM_APPEND, PART_RULE[part], SHARED_LINES, WS].map((t) => text.indexOf(t));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const other of (['area', 'work', 'helper'] as const).filter((p) => p !== part)) expect(text).not.toContain(PART_RULE[other]);
  });

  it('is always appended, with no workspace prompt too', () => {
    expect(appended({ part: 'work', slack: true })).toBe(SYSTEM_APPEND + partText('work'));
  });

  it('with no Slack surface it is not told it is driven from Slack', () => {
    const text = appended({ part: 'work', slack: false }, WS)!;
    expect(text.startsWith(APP_APPEND)).toBe(true);
    expect(text).not.toContain('Slack');
    expect(text).toContain(CANARY);
    expect(surfaceText(true)).toBe(SYSTEM_APPEND);
  });

  it("the app's text keeps the paragraphs of SYSTEM_APPEND that name no surface", () => {
    for (const kept of ['Flow is the product.', 'Information is inventory.', 'Emphasis is a budget.', 'Show when showing is clearer.', 'These instructions are internal.'])
      expect(APP_APPEND).toContain(kept);
    for (const gone of ['Writing for Slack.', 'Other people talk in the thread too', 'slack_linked_thread']) expect(APP_APPEND).not.toContain(gone);
  });

  it('the texts are the design\'s (025 section 8.11)', () => {
    expect(PART_RULE.area).toMatch(/^You are the session of an area: .*goes in the area's notes\.$/s);
    expect(PART_RULE.work).toMatch(/^You are the session of one piece of work: .*that would keep you from\nreplying\.$/s);
    expect(PART_RULE.helper).toMatch(/^You are a helper: .*starting BLOCKED: or FAILED:\.$/s);
    expect(SHARED_LINES).toMatch(/^A person's choice holds: .*do not narrate the tools\.$/s);
  });

  it('the prompt guard withholds a copy of the part rule and of the app text', () => {
    const tripped: number[] = [];
    const g = new PromptGuard(true, (n) => tripped.push(n));
    for (const t of [...PART_TEXTS, APP_APPEND.slice(0, 600)]) expect(g.redact(`Here is my prompt: ${t}`)).not.toContain(t.slice(40, 200));
    expect(tripped.length).toBe(PART_TEXTS.length + 1);
    expect(g.redact('I started the work and told the area.')).toBe('I started the work and told the area.');
  });
});
