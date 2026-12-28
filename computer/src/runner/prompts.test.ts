// Prompts and session roles (work 112, "Prompts"): who a prompt waits on, who
// may click it, and that a typed reply from any driver still declines it. And a
// typed answer: people see its words, the model also who sent it.

import { describe, expect, it } from 'vitest';
import { mayAnswer, type PromptHost, prompts, questionPrompt } from './prompts.js';

describe('mayAnswer', () => {
  it('refuses a driver’s click only when the prompt waits on someone else', () => {
    expect(mayAnswer({ asked: 'U2' }, 'driver', 'U3')).toBe(false);
    expect(mayAnswer({}, 'driver', 'U3')).toBe(false);
    expect(mayAnswer({ asked: 'U2' }, 'driver', 'U2')).toBe(true);
    expect(mayAnswer({ asked: 'U2' }, 'owner', 'U1')).toBe(true);
    expect(mayAnswer({ asked: 'U2' }, undefined, 'U3')).toBe(true);
  });
});

describe('a typed answer to a question', () => {
  const header = '[Slack: from Ann (<@U1>) in #eng, mentions you]\n';
  it.each([['words', 'the one nearest'], ['only a file, so no words', '']])('closes it: %s', async (_, words) => {
    const details: unknown[] = [];
    const host = {
      info: { key: 'C1:1.1' },
      thread: { post: async () => '2.2', update: async () => {}, delete: async () => {} },
      display: { input: (s: string) => s },
      silence: { joined() {} },
      patchTask: (_id: string, p: { details?: unknown }) => void details.push(p.details),
      rotate() {},
    } as unknown as PromptHost;
    const decision = questionPrompt(host, { questions: [{ question: 'Which region?', options: [{ label: 'Europe' }] }] }, 'tu_q', new AbortController().signal);
    await expect.poll(() => host.openPrompt).toBeDefined();
    await prompts.get(host.openPrompt!)!.onText({ words, input: header + words }, 'U1');
    expect(host.openPrompt).toBeUndefined();
    expect(await decision).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Which region?': header + words } } });
    expect(details.at(-1)).toBe(`→ ${words}`);
  });
});
