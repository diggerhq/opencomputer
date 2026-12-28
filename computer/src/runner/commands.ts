// `!` commands typed in the thread: the terminal's keyboard shortcuts and
// status line. Each one answers in the thread; a command that throws is
// reported there too (session.ts), otherwise the gateway would say it could
// not reach the session.

import type { PermissionMode } from '../protocol.js';
import type { Display } from './display.js';
import type { Harness } from './harness/types.js';
import { bootCommit, latestRelease, staleNote } from '../build.js';
import { gitDiff } from '../workspace.js';
import { helpText } from './help.js';
import { switchEffort, switchModel, switchSpeed } from './model-switch.js';
import type { SessionHooks, SessionInfo } from './session.js';
import type { Surface } from './api/surface.js';
import type { By } from './api/tap.js';

export const MODE_ALIASES: Record<string, PermissionMode> = {
  default: 'default',
  ask: 'default',
  accept: 'acceptEdits',
  acceptedits: 'acceptEdits',
  edits: 'acceptEdits',
  plan: 'plan',
  auto: 'auto',
  bypass: 'bypassPermissions',
  yolo: 'bypassPermissions',
};

/** What a command needs from the session it runs in. */
export interface CommandHost {
  info: SessionInfo;
  hooks: SessionHooks;
  thread: Surface;
  display: Pick<Display, 'kept'>;
  isBusy: boolean;
  threadId: string;
  model: string;
  say(text: string): Promise<void>;
  interrupt(by?: By): Promise<void>;
  stopAgents(): Promise<number>;
  setMode(mode: PermissionMode, by?: By): Promise<void>;
  updateContextBar(): Promise<void>;
  ensureHarness(): Harness;
  persist(by?: By): void;
  statusLine(): string;
}

/** `user`: the Slack user who typed it. */
export async function runCommand(s: CommandHost, cmd: string | undefined, arg: string, user: string) {
  switch (cmd?.toLowerCase()) {
    case 'help':
      return s.say(helpText(s.model, s.info.mode));
    case 'stop':
    case 'esc':
      if (/^agents?$/i.test(arg)) return stopAgents(s);
      return s.interrupt(user);
    case 'mode': {
      const mode = MODE_ALIASES[arg.toLowerCase()];
      if (!mode) return s.say(`modes: ${Object.keys(MODE_ALIASES).join(', ')}`);
      await s.setMode(mode, user);
      return s.say(`mode → \`${mode}\``);
    }
    case 'model':
      return switchModel(s, arg, user);
    case 'effort':
      return switchEffort(s, arg, user);
    case 'speed':
      return switchSpeed(s, arg, user);
    case 'status':
      return s.say(
        s.statusLine() +
          `\nthread \`${s.threadId}\` · cwd \`${s.info.cwd}\` · session \`${s.info.sdkSessionId ?? '-'}\` · bot \`${bootCommit ?? '?'}\`` +
          (staleNote() ? ` (${staleNote()})` : ''),
      );
    case 'diff': {
      const d = await gitDiff(s.info.cwd);
      if (!d) return s.say('no changes');
      if (s.info.kind === 'channel') await s.thread.setDiffView(d);
      return s.say('```\n' + s.display.kept(d).slice(0, 11000) + '\n```');
    }
    case 'restart':
      return restart(s);
    case 'done':
      if (s.info.kind !== 'channel') return s.say('`!done` archives a code channel; this is a thread');
      await s.thread.archive();
      return;
    default:
      return s.say(`unknown command \`!${cmd ?? ''}\`, try \`!help\``);
  }
}

async function restart(s: CommandHost) {
  if (!s.hooks.restart) return s.say('`!restart` works on a hosted runner; here, restart the process');
  const latest = latestRelease();
  // Restart even on the newest version: a new agent process also starts from a clean environment.
  const to = latest && latest !== bootCommit ? ` → \`${latest}\`` : '';
  await s.say(
    s.isBusy
      ? `restarting \`${bootCommit ?? '?'}\`${to} when this turn ends (\`!stop\` to end it now); the conversation carries over`
      : `restarting \`${bootCommit ?? '?'}\`${to}; your next message starts the new version and the conversation carries over`,
  );
  s.hooks.restart();
}

/** `!stop agents`: the one act that stops background agents; the session hears of each as Claude Code reports it. */
async function stopAgents(s: CommandHost) {
  const n = await s.stopAgents();
  return s.say(n ? `stopping ${n} background agent${n === 1 ? '' : 's'}` : 'no background agents are running');
}
