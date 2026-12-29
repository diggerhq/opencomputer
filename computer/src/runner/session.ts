// One Slack conversation (a thread, or a whole code channel) driving one
// long-lived agent harness (harness/types.ts; Claude Code today).
//
// Presence mechanics:
// - every model token streams into the current Segment (one Slack message)
// - tool calls show up the moment the model starts writing them, then flip to
//   done/error with a short output tail (timeline.ts)
// - a user message mid-turn joins the running turn (priority 'next') and the
//   output rotates to a fresh message below it: a conversation, not a log
// - permission prompts and AskUserQuestion become buttons; a typed reply while
//   a prompt is open answers it (prompts.ts)
// - Slack's native stop button and `!stop` interrupt the turn (commands.ts)
//
// The Session owns the harness, the turn and the live message; it reads the
// harness's records, never its own messages, and talks to Slack through its
// Surface (api/surface.ts); the API tap (api/tap.ts) hears turns, changing none.

import { Effect, Stream } from 'effect';
import type { WebClient } from '@slack/web-api';
import type { AgentsPanel } from './agents.js';
import type { History, Segment, Task } from './segment.js';
import { bashDetails, editStats, HIDDEN_TOOLS, fmtBytes, fmtStatus, summarizeOutput, todoDetails, toolTitle } from './format.js';
import { gitDiff } from '../workspace.js';
import { sessionNames } from './spec-view.js';
import type { Attachment } from './attachments.js';
import { addresses, labelled, messageParts, type Mentioned, type Said } from './names.js';
import type { WithLinked } from '../links.js';
import { log } from '../log.js';
import type { PermissionMode } from '../protocol.js';
import { attends, fromOther, senderOf } from './not-the-persons.js';
import { fileSender, type FileSender, type FileUpload } from './send-file.js';
import { cardSender } from './post-card.js';
import { TIERS } from '../tiers.js';
import { FIRST_THINKING_CARD_MS, OPENING_THINKING_CARD_MS, THINKING_CARD_MS, ThinkingCards } from './thinking.js';
import { Display } from './display.js';
import { TextTrail } from './text-source.js';
import { Silence, Unmarking, unmarked } from './silence.js';
import { SILENT } from './system-prompt.js';
import { close, type Compactor, type Gate, type Harness, type HarnessEvent, type HarnessKind, type Running, type StartSpec, type TaskRecord } from './harness/types.js';
import { claude } from './harness/claude/harness.js';
import type { SessionStatus, ThreadInfo } from './thread.js';
import { isSurface, SlackSurface, type Surface } from './api/surface.js';
import type { By, SentFrom } from './api/tap.js';
import { FOLD_AT, Timeline, tail } from './timeline.js';
import { replyToPrompts } from './prompt-replies.js';
import { permissionPrompt, prompts, questionPrompt } from './prompts.js';
import { runCommand } from './commands.js';
import { Compaction } from './compaction.js';
import { effortOf, speedOf, switchModel } from './model-switch.js';
import { TurnCloser } from './turn-close.js';
import { HeldSteer } from './held-steer.js';
import { LateNotes } from './late-notes.js';
import type { SessionHooks, SessionInfo } from './session-types.js';

export { SILENT, prompts };
export type { SessionHooks, SessionInfo };

const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash']);

/** Where a harness compacts only inside a turn: nothing to do between them. */
const NO_COMPACTOR: Compactor = { running: false, cancel() {}, turnEnded() {} };

export class Session {
  readonly thread: Surface;
  run?: Running;
  /** Subagent panels of this session; the last one takes new agents while any of its agents run. */
  private panels: AgentsPanel[] = [];
  private seg?: Segment;
  /** Folded earlier messages of this turn, once it outgrows FOLD_AT cards. */
  private history?: History;
  private busy = false;
  private turnStart = 0;
  /** A brand-new session (nothing to resume when it was created), and its thread-id header once started. */
  private readonly fresh: boolean;
  private introducing?: Promise<void>;
  private closer = new TurnCloser({
    busy: () => this.busy,
    setStatus: (s) => this.setStatus(s),
    closed: () => this.hooks.turns?.closed(),
    idle: () => this.hooks.busy?.(false),
  });
  /** A message went into the current harness; until then a credential change may replace it (prewarm). */
  private used = false;
  /** The harness conversation the session goes on in was adopted and has no message yet, so there is nothing to resume. */
  private blank = false;
  private touched = false;
  private timeline = new Timeline(
    () => this.out,
    () => this.seg,
    (s) => this.hooks.secrets?.redact(s) ?? s,
  );
  private tools = new Map<string, { name: string; input: any }>();
  private heldSteer = new HeldSteer({ running: () => this.timeline.longestRunning(), say: (t) => this.say(t) });
  private thinking = new ThinkingCards(this.timeline, () => this.hooks.turns?.thinkingShown());
  readonly compaction = new Compaction(
    this.timeline,
    (f) => (this.hooks.start?.lost(), this.hooks.turns?.compacted(f)),
    () => this.busy,
  );
  readonly shadow: Compactor;
  private ticker?: NodeJS.Timeout;
  readonly display: Display; // what every reader below gets of the harness's records
  /** The current text block, less a SILENT at either end. */
  private block?: Unmarking;
  /** The model text not yet passed to the segment: held text is timed from the model's delta, not its release (design 022, 8.2). */
  private trail = new TextTrail();
  readonly silence = new Silence();
  /** This turn showed something besides thinking. */
  private spoke = false;
  /** A message went into a running turn and no turn began since: the harness may start one on its own (shadow.ts). */
  private pending = false;
  /** The turn's message is addressed to the agent (not one it may stay silent on). */
  private addressed = true;
  /** The prompt a typed reply answers (prompts.ts), by prompt id. */
  openPrompt?: string;
  /** Work 112: the last sender when the gateway said they drive (not own) it; prompts wait on them. A participant's `!stop` leaves it. */
  driver?: string;
  maxModel?: string; // the route's model ceiling (model-access.ts): `!model` stays at or below it
  private costUsd = 0;
  private ctxTokens = 0;
  /** Whether the current model message already arrived as deltas. */
  private streamedText = false;
  readonly notes = new LateNotes(() => this.busy, (t) => ((this.pending = true), Effect.runSync(this.ensureHarness().send({ text: t, attachments: [] }, 'steer')))); // no person's message: unrecorded
  readonly sendFile: FileSender; // send_file and `calvin-send-file` (the runner serves it): one limit for both
  readonly postCard = cardSender({ slack: () => (this.thread.slack ? (text, blocks) => this.below(async (b) => void (await b, await this.thread.post(text, blocks))) : undefined), log: () => this.hooks.api?.cards, display: (s) => this.display.whole(s), leaks: (b) => this.hooks.secrets?.foundIn(b), posted: (at) => this.hooks.turns?.cardPosted(at) });

  constructor(
    public info: SessionInfo,
    client: WebClient | Surface,
    private save: () => void,
    public hooks: SessionHooks = {},
    /** What runs the model: the session spec's harness (work 082), Claude Code by default. */
    readonly kind: HarnessKind = claude,
  ) {
    this.display = new Display(hooks);
    this.shadow = kind.compactor?.(this) ?? NO_COMPACTOR;
    this.thread = isSurface(client) ? client : new SlackSurface(client, info as ThreadInfo);
    this.fresh = !info.sdkSessionId && !info.began;
    this.sendFile = fileSender({
      cwd: info.cwd,
      slack: this.thread.slack ? (f) => this.below((b) => this.thread.upload(f, b)) : undefined,
      slackLink: this.thread.slack ? (f) => this.linkInSlack(f) : undefined,
      log: () => this.hooks.api?.files,
      api: () => this.hooks.work?.api,
      leaks: () => this.hooks.secrets,
      posted: (p) => this.hooks.turns?.filePosted(p),
      late: (l) => this.notes.add(l),
      uploading: (d) => this.hooks.uploading?.(d),
    });
  }

  /** In Slack, a link to the app for a file Slack does not take (design 022 5.1). */
  private async linkInSlack(f: FileUpload): Promise<boolean> {
    const origin = await this.hooks.work?.api.origin?.();
    const at = origin && this.hooks.api ? ` Open it in the app: ${origin}/computer/work/t/${this.hooks.api.files.sessionId}` : '';
    await this.below(async (b) => void (await b, await this.thread.post(`${f.filename} is too large for Slack (${fmtBytes(f.bytes)}).${at}`, [])));
    return !!at;
  }

  /** The Slack client; the runner replaces it when the bot token rotates. */
  get client() { return this.thread.client; }
  set client(c: WebClient) { this.thread.client = c; }

  get isBusy() { return this.busy; }

  /** The thread's id in a copyable form: the fork directory and branch suffix (`sp/<id>`). */
  get threadId() { return sessionNames(this.info).dir; }

  private get out(): Segment {
    if (this.seg?.full) this.rotate();
    return (this.seg ??= this.segment());
  }

  /** A new live message; it streams only after the intro, the last turn's message and what was echoed, so the thread reads in order. */
  private segment() {
    return this.thread.segment(this.silence.after(this.introducing, this.closer.settled, this.thread.echoed));
  }

  // ---------------------------------------------------------------- input

  /**
   * Start the intro, names and attachments together. Only output waits for the intro.
   * `written`: the message as the platform wrote it (contracts/host/input.ts): nothing is looked up.
   */
  async send(message: string | WithLinked, userId: string | undefined, files: Attachment[] | Promise<Attachment[]> = [], mentioned?: Mentioned, from?: SentFrom, role?: 'owner' | 'driver' | 'participant', written?: Said) {
    this.shadow.cancel();
    this.info.userId = userId ?? this.info.userId;
    if (role !== 'participant') this.driver = role === 'driver' ? userId : undefined;
    const { own: raw, linked } = typeof message === 'string' ? { own: message, linked: '' } : message;
    const { bang, tier, words: typed, body: modelText } = messageParts(raw, linked);
    const urgent = bang && !(this.busy && this.compaction.running); // a compaction is stopped by a stop only: the message steers
    const intro = this.intro();
    if (tier) {
      await intro; // the model switch answers below the intro
      await switchModel(this, tier, from?.actor ?? userId);
      if (!(written ? written.input : typed || linked) && !(await files).length) return;
    }
    const named = written ?? (mentioned === undefined ? { words: typed, input: modelText } : this.timed('names', labelled(this.thread, typed, userId ?? '', mentioned, modelText)));
    const [start, tools] = [this.hooks.start?.read(this.busy && !urgent), this.busy ? undefined : this.refreshTools(this.run)];
    const [{ words, input: text }, atts] = await Promise.all([named, files]);
    const person = !senderOf(from?.actor);
    const input = () => (from?.sender ? fromOther(from.sender, text, this.hooks.start?.speaker(from.actor)) : text); // what the model reads, read once `start` is; the log keeps the text as sent
    if (await replyToPrompts(this, { words, input: input() }, userId ?? '', from, (closes) => this.hooks.api?.replied(text, userId, closes, from, mentioned) ?? 0)) return void (person && this.silence.joined());
    // `!! text` is Esc + type: stop what's running, then redirect. The API records the message before the harness stops.
    const stopping = urgent && this.busy;
    if (stopping) this.hooks.api?.sent(text, userId, false, from, mentioned);
    if (stopping) await (this.hooks.turns?.interrupting('interrupted'), this.stopTurn());
    await (this.hooks.turns?.awaited(start) ?? start); // the same wait, reported (`start.read`)
    if (!stopping && this.busy) this.rotate();
    if (tools) await tools;
    const h = this.ensureHarness();
    const body = this.notes.with(this.hooks.start?.before(input(), mentioned === false, () => this.hooks.api?.earlier() ?? '') ?? input());
    this.used = true;
    if (this.busy) this.pending = true;
    if (!stopping) this.hooks.api?.sent(text, userId, this.busy && !urgent, from, mentioned);
    // Mid-turn messages land at the next tool boundary, like Claude Code's queue.
    Effect.runSync(h.send({ text: body, attachments: atts }, this.busy && !urgent ? 'steer' : 'queue', from?.turnId));
    this.hooks.turns?.pushed(this.busy && !urgent, person ? 'person' : 'agent', from?.turnId);
    this.silence.sent(attends(from?.actor, { first: this.fresh && !this.turnStart, actor: this.hooks.work?.role()?.name === 'actor' }), this.busy && !urgent, mentioned === false);
    if (this.busy) return void (person && !urgent && this.heldSteer.arm());
    this.addressed = addresses(mentioned);
    this.beginTurn();
    // An addressed turn's message opens now, before the model answers (work 068); a steer's output follows its turn's.
    if (this.addressed) this.timeline.open();
  }

  async command(raw: string, userId: string) {
    this.shadow.cancel();
    const [cmd, ...rest] = raw.slice(1).trim().split(/\s+/);
    // A command that throws answers in the thread; otherwise the gateway would report it as "couldn't reach the session".
    return runCommand(this, cmd, rest.join(' '), userId).catch((e) => this.say(`:warning: \`!${cmd}\` failed: ${e?.message ?? e}`));
  }

  /** The session's model, else its harness's default tier (Claude's honours $MODEL). */
  get model() {
    return this.info.model ?? TIERS[this.kind.id].default;
  }

  async interrupt(by?: By) {
    this.shadow.cancel();
    if (by !== undefined) this.hooks.api?.stopping(by);
    for (const p of [...prompts.values()]) if (p.session === this) await p.cancel();
    if (this.busy) await (this.hooks.turns?.interrupting('cancelled'), this.stopTurn());
  }

  /** Takes back the steer sent as `id` if the agent has not read it (the app's Edit and Remove): true when gone. */
  async withdraw(id: string) { const h = this.busy ? this.run?.harness : undefined; return h?.withdraw ? Effect.runPromise(h.withdraw(id)).then((gone) => (gone && this.hooks.turns?.withdrawn(id), gone)) : false; }
  /** The harness would not stop (the API's 10 s): its process ends, and the pump ends the turn `crashed`. */
  kill() { this.run && close(this.run); }
  get asks() { return this.hooks.api?.asks; }

  /** Stop the running turn; never fails. */
  private stopTurn() { return this.run && Effect.runPromise(this.run.harness.interrupt); }

  persist(by?: By) { this.hooks.api?.syncSettings(by); this.save(); } // the one way `info` is kept, so no setting changes unlogged

  async setMode(mode: PermissionMode, by?: By) {
    if (this.run) await Effect.runPromise(this.run.harness.setMode(mode));
    if (mode !== 'plan') this.info.modeBeforePlan = undefined;
    else if (this.info.mode !== 'plan') this.info.modeBeforePlan = this.info.mode;
    this.info.mode = mode;
    this.persist(by);
    if (this.info.kind === 'channel') void this.updateContextBar();
  }

  // ---------------------------------------------------------------- agent

  /**
   * Start the harness before the first message, so its start-up (230–450 ms)
   * is off the turn. It copies the environment at spawn, so call it once the
   * model environment is set (runner/model-access.ts); `renew` replaces a
   * harness no message went into yet (that environment changed since it started).
   */
  prewarm(renew = false) {
    if (renew) this.shadow.cancel();
    if (renew && !this.used) this.drop();
    this.ensureHarness();
  }

  /** `run` ends; the next harness resumes the conversation. */
  private drop(run = this.run) { if (run && run === this.run) (this.run = undefined), close(run), this.hooks.turns?.harnessEnded(); }
  /** Before a turn: a harness that cannot catch up with the connectors' tools as they are now is replaced (design 032, section 4). */
  private refreshTools = (run?: Running) => run?.harness.refreshTools?.().then((kept) => void (kept || this.busy || this.drop(run)));

  /** The runner is quitting: the harness's scope closes now (its finalizers end its process), not at exit. Settles once what a turn withheld is posted, one that just ended too. */
  async end() {
    const run = this.run;
    (this.run = undefined), run && close(run);
    if (this.silence.shown) this.tell(this.display.ended()), this.emit('', true), await Promise.all([this.silence.release(), this.seg?.close()]);
    await this.closer.settled;
  }

  /** The harness, started if it is not up. */
  ensureHarness(): Harness {
    if (this.run) return this.run.harness;
    const spec = this.spec();
    (this.used = false), this.hooks.start?.lost(!spec.resume, () => this.silence.person);
    const run = (this.run = this.kind.start(spec));
    // Up once its start-up handshake answers, before any turn when prewarmed.
    Effect.runPromise(run.harness.ready).then(
      () => this.run === run && this.hooks.turns?.harnessStarted(run.harness.startup),
      () => {},
    );
    void this.pump(run);
    return run.harness;
  }

  /** What a harness for this session starts with, now. */
  spec(): StartSpec {
    const { cwd, sdkSessionId, mode } = this.info;
    return { cwd, resume: this.blank ? undefined : sdkSessionId, mode, model: this.model, effort: effortOf(this.info), speed: speedOf(this.info), gate: this.gate, connectors: this.hooks.connectors, tools: { cwd: () => cwd, hooks: this.hooks, sendFile: this.sendFile, postCard: this.postCard, remind: this.remind } };
  }

  /** What a turn about to end with `last` is asked first (page.ts). */
  readonly remind = (last?: string) => this.silence.asked(this.hooks.page?.reminder(last), last);

  /** A claimed spare's harness (work 069, harness/claude/spare.ts): already up, as a prewarmed one is. */
  claimed(run: Running, parkedMs?: number) {
    (this.run = run), (this.used = false), this.hooks.start?.lost(true), this.hooks.turns?.harnessStarted({ parkedMs }), void this.pump(run);
  }

  /** Continue on a compacted fork, or on a new conversation (`anew`), of harness/claude/shadow.ts: it replaces the harness as prewarm(true) does, and its id is persisted. */
  adopt(run: Running, sdkSessionId: string, ctxTokens: number, anew = false) {
    const old = this.run;
    (this.run = run), (this.info.sdkSessionId = sdkSessionId), (this.ctxTokens = ctxTokens), (this.blank = anew), this.hooks.start?.lost(anew);
    old && close(old), this.persist();
    if (this.info.kind === 'channel') void this.updateContextBar();
    void this.pump(run);
  }

  readonly gate: Gate = async (name, input, ask) =>
    (this.shadow.cancel(), ask.kind === 'question') ? questionPrompt(this, input as any, ask.id, ask.signal) : permissionPrompt(this, name, input, ask);

  private async pump(run: Running) {
    const record = (e: HarnessEvent) => {
      if (e.t === 'live') e.at ??= Date.now(); // one stamp for the app's delta and Slack's write (design 022, 8.2)
      this.hooks.turns?.event(e), this.hooks.event?.(e), this.compaction.observe(e);
      if (e.t === 'live' && e.kind === 'text' && e.delta) (this.streamedText = true), this.trail.heard(e, this.hooks.api?.textItem?.(e.id)); // as the model wrote it
      this.tell(this.display.shown(e));
    };
    let last: string | undefined; // the process's last word, once it died
    try {
      await Effect.runPromise(Stream.runForEach(run.harness.events, (e) => Effect.sync(() => record(e))));
    } catch (e: any) {
      if (this.run !== run) return void log.info('replaced harness ended', e?.message ?? e); // prewarm(true) closed it
      log.error('harness died', e);
      this.hooks.turns?.harnessDied(), (last = this.display.reason(String(e?.message ?? e)));
    } finally {
      if (this.run === run) { // one replaced before its first message (prewarm) leaves the turn to its successor
        this.run = undefined;
        this.hooks.turns?.harnessEnded();
        if (this.busy) this.endTurn('crashed', last ?? ''); // a turn the harness took down: its card shows why
        if (last !== undefined) this.closer.next(() => this.say(`:warning: agent process ended: ${last}`)); // below the turn's footer; not waited for: what is sent next finds no dead harness
      }
    }
  }

  /** Records as they may be shown, to the API's tap and to Slack. */
  private tell(records: HarnessEvent[]) {
    for (const e of records) {
      this.hooks.api?.event(e);
      try { this.onEvent(e); } catch (err) { log.error('onEvent', err); }
    }
  }

  private beginTurn() {
    if (this.busy) return;
    this.shadow.cancel(); // a fork never swaps under a turn
    this.pending = false;
    this.busy = true;
    this.hooks.api?.began();
    this.turnStart = Date.now();
    this.touched = false;
    this.spoke = false;
    this.silence.began();
    void this.setStatus('processing');
    this.hooks.busy?.(true);
    this.ticker = setInterval(() => this.timeline.tick(), 3000);
  }

  private onEvent(e: HarnessEvent) {
    this.silence.event(e);
    switch (e.t) {
      case 'session':
        (this.info.sdkSessionId = e.ref.id), (this.blank = false);
        this.info.model = e.model;
        this.persist();
        if (e.note) void this.say(e.note);
        if (this.info.kind === 'channel') void this.updateContextBar();
        return;
      case 'request':
        if (e.phase === 'start') return this.requesting();
        this.output();
        if (e.phase === 'first_token') {
          this.timeline.abandonRunning();
          this.streamedText = false;
        }
        if (e.phase === 'first_token' || e.usage) { // this call's input, where reported (Claude: first token; Codex: the end); the turn's sums every call
          const u = e.usage ?? { input: 0 };
          this.ctxTokens = u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
        }
        return;
      case 'block':
        this.output();
        if (e.phase === 'end') return this.emit('', true), (this.block = undefined), this.thinking.stop(e.id);
        if (e.kind === 'thinking')
          this.thinking.start(e.id, this.timeline.opening ? OPENING_THINKING_CARD_MS : this.addressed && !this.seg && !this.spoke ? FIRST_THINKING_CARD_MS : THINKING_CARD_MS);
        else if (e.kind === 'tool' && e.name) {
          if (HIDDEN_TOOLS.has(e.name)) this.timeline.hide(e.id);
          else {
            this.spoke = true;
            this.timeline.setTask({ id: e.id, name: e.name, title: `${e.name}…`, status: 'in_progress' });
          }
        } else if (e.kind === 'text') (this.block = new Unmarking()), this.trail.began(e.id);
        return;
      case 'live':
        this.output();
        return e.kind === 'text' ? this.emit(e.delta) : this.thinking.delta(e.id, e.delta);
      case 'message':
        return this.output();
      // A message that never streamed (some SDK failures, notably external-auth
      // validation, arrive only whole): without it Slack showed an empty $0.00
      // completion and hid the actionable error from the person.
      case 'text':
        if (!this.streamedText && e.delta) this.emit(e.delta, true);
        return;
      case 'tool':
        return this.onTool(e);
      case 'tool_result':
        return this.heldSteer.cancel(), this.onToolResult(e);
      case 'task':
        return this.onTask(e);
      case 'turn_ended':
        this.costUsd = e.costTotalUsd ?? this.costUsd;
        return this.endTurn(e.reason === 'interrupted' ? 'interrupted' : e.detail);
    }
  }

  /** Model output for the turn: it is running, and the runner hears of it. */
  private output() {
    this.beginTurn();
    this.hooks.output?.();
  }

  /** The harness started a request with no turn open: a message it held over (a steer with no tool boundary left) starts one, unseen until its first token. */
  private requesting() {
    if (this.busy) return;
    this.shadow.cancel();
    if (this.pending) this.beginTurn();
  }

  /**
   * Model text → the live message, without a SILENT that begins or ends its
   * block (silence.ts), which is never shown.
   */
  private emit(t: string, end = false) {
    const first = this.block && !this.block.shown;
    t = this.block ? this.block.push(t, end) : unmarked(t);
    if (t) {
      if (first && this.seg?.endsWithText()) this.out.text('\n\n');
      if (t.trim()) this.spoke = true;
      this.timeline.closeRun();
      this.maybeFold();
      this.out.text(t, this.trail.release(t.length));
    }
    if (end) this.trail.drop();
  }

  /** Subagent lifecycle → the agents panel. Arrives during and after turns. */
  private onTask(e: TaskRecord) {
    const owner = this.panels.find((p) => p.has(e.id));
    if (owner) return void owner.onEvent(e);
    if (e.state !== 'started') return;
    let panel = this.panels.at(-1);
    if (!panel?.running || panel.dropped) {
      if (this.busy) this.rotate(); // the panel is posted below what streamed so far; narration continues under it
      panel = this.thread.panel((id) => this.stopTask(id), this.silence.shown && this.silence.after());
      this.silence.closing(panel.posted);
      this.panels.push(panel);
    }
    panel.onEvent(e);
  }

  /** `!stop agents`: every running subagent, as their Stop buttons would; how many. */
  async stopAgents() {
    const n = await Promise.all(this.panels.map((p) => p.stopAll()));
    return n.reduce((a, b) => a + b, 0);
  }

  /** Stop one subagent (the panel's Stop button and `subagents.stop` alike); its `stopped` record ends it. */
  async stopTask(id: string) {
    if (this.run) await Effect.runPromise(this.run.harness.stopTask(id));
  }

  /** A tool call, whole: a subagent's goes under the call that started it. */
  private onTool(e: Extract<HarnessEvent, { t: 'tool' }>) {
    if (HIDDEN_TOOLS.has(e.name)) return;
    const title = toolTitle(e.name, e.input, this.info.cwd);
    if (e.parent) return this.patchTask(e.parent, { details: `↳ ${title}` });
    const input = e.input as any;
    this.tools.set(e.id, { name: e.name, input });
    const details = e.name === 'TodoWrite' ? todoDetails(input) : e.name === 'Bash' ? bashDetails(input, this.info.cwd) : editStats(e.name, input);
    this.patchTask(e.id, { name: e.name, title, details, status: 'in_progress' });
  }

  private onToolResult(e: Extract<HarnessEvent, { t: 'tool_result' }>) {
    const tool = this.tools.get(e.id);
    if (!tool) return;
    if (FILE_TOOLS.has(tool.name) && e.ok) this.touched = true;
    const prev = this.timeline.get(e.id)?.details;
    const details = prev?.startsWith('running') ? undefined : prev;
    this.patchTask(e.id, { status: e.ok ? 'complete' : 'error', details, output: e.ok ? summarizeOutput(tool.name, e.output) : tail(e.output, 240) });
  }

  private endTurn(failure?: string, detail = failure) {
    if (!this.busy) return;
    this.tell(this.display.ended()), this.emit('', true); // a stopped turn never sees its text block end: what it holds back is shown
    this.shadow.turnEnded(this.ctxTokens, !this.pending); // a held-over message may start the next turn at once
    const { silent, hidden } = this.silence.ended(!!failure);
    // Claude Code's word for a stop (or a failure). A refusal for credits has the gateway's paywall in Slack, not a reason.
    const reason = failure === 'credits' ? undefined : failure && (failure === 'error_during_execution' ? 'interrupted' : failure);
    this.hooks.turns?.ended(hidden, failure), this.hooks.api?.ended(failure, silent, detail);
    clearInterval(this.ticker), this.heldSteer.cancel();
    this.thinking.clear();
    this.timeline.endTurn(reason);
    (this.history = this.block = undefined), this.trail.ended();
    const seg = this.seg;
    this.seg = undefined;
    this.busy = false;
    // Off the pump (turn-close.ts): the next turn's events don't wait for chat.stopStream.
    if (hidden) return (log.info(`${this.threadId}: stayed silent`), this.closer.discard(seg));
    const footer = (reason ? `⏹ ${reason} · ` : '') + this.statusLine(Date.now() - this.turnStart, false);
    const touched = this.touched;
    this.closer.finish(seg ?? this.segment(), footer, () => {
      if (this.info.kind !== 'channel') return;
      void this.updateContextBar();
      if (touched) void gitDiff(this.info.cwd).then((d) => void (d && this.thread.setDiffView(d)));
    });
  }

  statusLine(durMs?: number, withCost = true) {
    return fmtStatus({ ...this.info, durMs, ctxTokens: this.ctxTokens, costUsd: withCost ? this.costUsd : undefined });
  }

  // ---------------------------------------------------------------- live message

  patchTask(id: string, patch: Partial<Task>) { this.timeline.patchTask(id, patch); }

  /**
   * New narration is starting after the live message already holds FOLD_AT
   * cards: fold that message into the turn's compact history and continue in
   * a fresh one, so a long turn never shows more than a few steps at once.
   */
  private maybeFold() {
    const seg = this.seg;
    if (!seg || this.silence.shown || seg.endsWithText() || seg.openTasks().length || seg.cards < FOLD_AT) return;
    this.seg = undefined;
    this.timeline.dropRun();
    (this.history ??= this.thread.history()).fold(seg);
  }

  /** send_file and post_card: `post` lands below the current message (after its last text, or a fresh session's intro) once `before` settles; output continues under it. Of a turn withheld until it ends (silence.ts) only `post` shows, at once. */
  private async below(post: (before?: Promise<unknown>) => Promise<void>) {
    const seg = this.silence.shown ? undefined : this.seg;
    this.rotate();
    await post(Promise.allSettled([seg?.close() ?? this.introducing, this.thread.echoed]));
  }

  /** Finalize the current message; the next output starts a new one below. */
  rotate() {
    if (this.timeline.opening) this.timeline.closeRun(); // an unclaimed `Started` card is done, not "continues below"
    const seg = this.seg;
    this.seg = undefined;
    this.history = undefined; // what follows sits below a user message or prompt
    if (!seg || seg.empty) return;
    // Running steps continue in the next message; don't leave spinners behind.
    for (const t of seg.openTasks()) seg.task({ ...t, status: 'pending', details: 'continues below ↓', elapsed: undefined });
    this.timeline.dropRun(); // the run's card belongs to the old message
    this.silence.closing(seg.close({ sessionStatus: 'processing' }));
  }

  // ---------------------------------------------------------------- slack

  /** A brand-new session's first reply, above any output (thread.ts); posted once, never throws. */
  private intro() {
    if (this.fresh) this.introducing ??= this.timed('intro', this.thread.intro(this.threadId, sessionNames(this.info).buttonAddress));
    return this.introducing;
  }

  private timed<T>(part: 'names' | 'intro', p: Promise<T>): Promise<T> {
    return this.hooks.turns?.timed(part, p) ?? p;
  }

  say(text: string) { return this.thread.say(text); }
  setStatus(status: SessionStatus) { return this.thread.setStatus(status); }

  updateContextBar() {
    return this.thread.showContext({ ...this.info, costUsd: this.costUsd, ctxTokens: this.ctxTokens });
  }
}
