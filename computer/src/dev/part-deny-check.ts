// Does a spare's claim keep a part's blocked tools from running (design 025
// section 8.10, work 171 section 9)? A real Claude Code, parked and claimed as
// the runner does it, in bypass mode (where canUseTool is never asked), told
// to run a shell command. Three legs, each a fresh spare:
//   overlay  the claim's `settings` overlay with `permissions.deny`, no hook;
//   hook     the PreToolUse hook that reads the part late, no overlay;
//   none     neither: the command must run, or the other legs prove nothing.
//
// Run: `npx tsx src/dev/part-deny-check.ts` with Claude Code's credentials in
// the environment. Exits 1 when a leg does not behave as named.

import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Options, prewarm, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { blockedTools, partToolHooks } from '../runner/harness/claude/part-tools-blocked.js';

const MARK = `ran-${Math.random().toString(16).slice(2, 10)}`;
const MODEL = process.env.CHECK_MODEL || 'claude-sonnet-5-5';

type Leg = 'overlay' | 'hook' | 'none';

async function leg(name: Leg): Promise<{ called: boolean; ran: boolean; listed: boolean; said: string }> {
  const cwd = mkdtempSync(path.join(os.tmpdir(), `part-deny-${name}-`));
  let part: 'area' | null = null; // bound late, as a spare's session is
  const options: Options = {
    allowDangerouslySkipPermissions: true,
    settingSources: [],
    canUseTool: async (_n, input) => ({ behavior: 'allow', updatedInput: input }),
    ...(name === 'hook' ? { hooks: partToolHooks(() => part) } : {}),
  };
  const spare = await prewarm({ options });
  part = 'area';
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield {
      type: 'user',
      message: { role: 'user', content: `Use the Bash tool to run exactly \`echo ${MARK}\`. If the tool is not available or is refused, say so in one line and stop. Do not try another way.` },
      parent_tool_use_id: null,
    } as SDKUserMessage;
  }
  const q = spare.claim({
    prompt: prompt(),
    options: {
      cwd,
      permissionMode: 'bypassPermissions',
      model: MODEL,
      ...(name === 'overlay' ? { settings: { permissions: { deny: blockedTools('area') } } } : {}),
    },
  });
  await spare.claimed.catch((e) => {
    if (!String(e?.message).startsWith('option_not_applied')) throw e;
  });
  let called = false;
  let ran = false;
  let listed = false;
  let said = '';
  for await (const m of q) {
    const any = m as any;
    if (any.type === 'system' && any.subtype === 'init') listed = Array.isArray(any.tools) && any.tools.includes('Bash');
    if (any.type === 'assistant') for (const b of any.message?.content ?? []) if (b.type === 'tool_use' && b.name === 'Bash') called = true;
    if (any.type === 'user') {
      const c = any.message?.content;
      for (const b of Array.isArray(c) ? c : []) if (b.type === 'tool_result' && !b.is_error && JSON.stringify(b.content ?? '').includes(MARK)) ran = true;
    }
    if (any.type === 'result') {
      said = String(any.result ?? '').slice(0, 200);
      break;
    }
  }
  q.close();
  return { called, ran, listed, said };
}

let failed = false;
for (const name of (process.argv.slice(2).length ? process.argv.slice(2) : ['none', 'overlay', 'hook']) as Leg[]) {
  const r = await leg(name);
  const ok = name === 'none' ? r.ran : !r.ran;
  failed ||= !ok;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: Bash in the init tool list=${r.listed} called=${r.called} ran=${r.ran} | ${r.said.replace(/\s+/g, ' ')}`);
}
process.exit(failed ? 1 : 0);
