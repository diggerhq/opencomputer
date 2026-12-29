// What a person said in Slack, handed to the session: a message or a `!command`, as the gateway vouches for it
// (contracts/host/input.ts). It comes typed, with all of it in it, or, until host protocol 10, as Slack has it. Both
// become one `Received` here and are handled the same way.
//
// Invariants:
// - nothing here asks Slack about a typed message: its text is whole, and its 👀 is the Slack actor's, so no
//   reaction is touched for it. Only the old form has a `ts`, and only a `ts` has a reaction;
// - an order to the session (a command, `!!`, a model tier) is read from the message as the person wrote it, never
//   from the text for the model, which has other people's words in it;
// - whether the sender may change settings is the gateway's `authority`, never worked out here;
// - a file that cannot be read is told to the model, never dropped.

import type { ApiInput9, TypedInput9 } from '../../contracts/host/input.js';
import { commandAction, commandWord } from '../access.js';
import { type Linked, linkedFiles, slackLinked, type WithLinked, withLinked } from '../links.js';
import type { SlackFile } from '../protocol.js';
import type { SentFrom } from './api/tap.js';
import type { Attachment, PassedFile } from './attachments.js';
import type { Mentioned, Said } from './names.js';
import type { Session } from './session.js';
import { heldFiles, withPasses, withPersonFiles } from './slack-files.js';

/** The Slack message a turn's input is (contracts/host/input.ts `slack-turn`), as the Slack actor read it. `context`: the messages held for the thread since its last turn (none, or one `context` entry). */
export interface SlackTurn {
  userId: string;
  ts: string;
  files?: SlackFile[];
  mentioned?: boolean;
  mentionedInline?: boolean;
  context?: Linked[];
  linked?: Linked[];
}

/** Whether who sent an input has the owner's rights: the gateway's word, never worked out here. */
export type Authority = ApiInput9['authority'];
/** An input a person said, of either form. */
export type SaidInput = { authority: Authority } & ({ as: 'slack-turn'; turn: SlackTurn; passes?: Record<string, string> } | { as: 'typed'; input: Exclude<TypedInput9, { kind: 'answer' }> });

/** `input` when it is something said: a message or a command, not a press. */
export function saidOf(input: ApiInput9 | undefined): SaidInput | undefined {
  const said = input?.as === 'slack-turn' || (input?.as === 'typed' && input.input.kind !== 'answer');
  return said ? (input as unknown as SaidInput) : undefined;
}

/** A press on a prompt's button: who pressed it and what it says. */
export function pressOf(input: ApiInput9 | undefined): { userId: string; value: string; name?: string } | undefined {
  if (input?.as === 'slack-press') return input.press;
  return input?.as === 'typed' && input.input.kind === 'answer' ? { userId: input.input.sender.id, value: input.input.value, name: input.input.sender.name || input.input.sender.id } : undefined;
}

export const hasFiles = (said: SaidInput) => !!(said.as === 'slack-turn' ? said.turn.files : said.input.kind === 'message' ? said.input.files : undefined)?.length;

interface Received {
  userId: string;
  /** `!name args`; absent: a message. */
  command?: string;
  /** As the person wrote it; of the old form, with the threads it links below it. */
  original: string | WithLinked;
  /** What people and the model read of it; absent: the session looks the names up and writes it. */
  written?: Said;
  mentioned?: Mentioned;
  slackFiles: PassedFile[];
  /** Files of the held messages: not for the model, and copied into the store once the agent takes the turn. */
  heldFiles: PassedFile[];
  /** Files known only by name: told to the model as not read. */
  unread: Attachment[];
  from: SentFrom;
  /** The Slack message, of the old form only: its 👀 is this runner's to take off. */
  ts?: string;
}

const mentionedAs = (mentioned: boolean | undefined, inline: boolean | undefined): Mentioned | undefined => (mentioned && inline ? 'inline' : mentioned);
const isCommand = (text: string) => text.startsWith('!') && !text.startsWith('!!');

function read(text: string, said: SaidInput, from: SentFrom): Received {
  if (said.as === 'slack-turn') {
    const m = withPasses(said.turn, said.passes);
    const linked = slackLinked(m);
    const slackFiles = [...(m.files ?? []), ...linkedFiles(linked)];
    return {
      userId: m.userId,
      ...(isCommand(text) && { command: text }),
      original: withLinked(text, linked),
      mentioned: mentionedAs(m.mentioned, m.mentionedInline),
      slackFiles,
      heldFiles: heldFiles(m, slackFiles),
      unread: [],
      from: withPersonFiles(m, from),
      ts: m.ts,
    };
  }
  const { input } = said;
  const base = { userId: input.sender.id, original: input.original, slackFiles: [], heldFiles: [], unread: [], from };
  if (input.kind === 'command') return { ...base, command: `!${input.name} ${input.args}`.trimEnd() };
  const { addressed, mentionedInline } = input.sender;
  return { ...base, written: { words: input.words, input: input.text }, mentioned: mentionedAs(addressed, mentionedInline), unread: (input.files ?? []).map(notRead) };
}

const notRead = (f: { name: string; mimetype: string }): Attachment => ({ name: f.name, path: '', mimetype: f.mimetype, error: 'this session cannot read it yet' });

export interface PersonInputDeps {
  /** The session, about to take new work for `turnId` from `who` (`ts`: the Slack message, of the old form only); throws when there is none or the runner is on its way out. */
  take(turnId: string | undefined, who: { userId: string; ts?: string }): Session;
  /** Why no turn can run now (model-access.ts); commands still do. */
  refusal(): string | undefined;
  /** Slack's files, downloaded for the agent. */
  fetch(files: PassedFile[]): Promise<Attachment[]>;
  /** Held messages' files, downloaded for the copy the store may get. Never throws. */
  stage(files: PassedFile[]): void;
}

export class PersonInput {
  /** Messages of the old form that started a turn: their 👀 comes off once output starts. One queued into a running turn keeps its own. */
  private awaiting: { s: Session; ts: string }[] = [];

  constructor(private deps: PersonInputDeps) {}

  /** The turn's first output is there. */
  output() {
    for (const { s, ts } of this.awaiting.splice(0)) this.eyes(s, ts, 'remove');
  }

  /** Settles once the session took it: the next one may follow. */
  async handle(text: string, input: SaidInput, sentFrom: SentFrom): Promise<void> {
    const { command, userId, ts, ...m } = read(text, input, sentFrom);
    const s = this.deps.take(sentFrom.turnId, { userId, ts });
    const { authority } = input;
    s.thread.called(userId, input.as === 'typed' ? input.input.sender.name || userId : undefined);
    if (command) {
      if (authority !== 'owner' && commandAction(command) === 'settings') await s.say(`<@${userId}> only the session's owner can use \`!${commandWord(command)}\`.`);
      else await s.command(command, userId);
      return this.eyes(s, ts, 'remove');
    }
    const refused = this.deps.refusal();
    if (refused) return void (await s.say(refused), this.eyes(s, ts, 'remove'));
    if (s.isBusy) this.eyes(s, ts, 'add');
    else if (ts) this.awaiting.push({ s, ts });
    // At arrival, as the message's own files are, and not when the turn is taken: behind a long turn that is after the
    // passes have ended, and the copy would be lost. The price is the bytes of a message that is never taken.
    if (m.heldFiles.length) this.deps.stage(m.heldFiles);
    const files = m.slackFiles.length ? this.deps.fetch(m.slackFiles) : m.unread;
    await s.send(m.original, userId, files, m.mentioned, m.from, authority, m.written);
    // The Slack actor set the status to `processing` on receipt. A reply that only
    // answered an open prompt starts no turn, and nothing would clear it.
    if (!s.isBusy) void s.setStatus('active');
  }

  private eyes(s: Session, ts: string | undefined, how: 'add' | 'remove') {
    const channel = s.thread.slack && s.info.channel;
    if (ts && channel) void s.client.reactions[how]({ channel, timestamp: ts, name: 'eyes' }).catch(() => {});
  }
}

