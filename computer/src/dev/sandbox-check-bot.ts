// The part of sandbox-check.ts about published bots (design 031, section 3.2; `--bot`): a stand-in bot's threads beside a
// person's, on one host. sandbox-check.ts owns the fake gateway, the collector, the threads and the cleanup; this file
// starts and stops the hosts, asks from shells inside, and prints the timings.
//
// Two hosts, one after the other, on the same directories:
//   A  SP_POOL_SIZE=0: the refusals; what a shell inside a bot's session finds of the owner, of the organization's
//      repositories and of its Slack token; the real `checkout_repo` for a repository on the list and one that is not; a
//      shell in the bot's helper container and what its token socket answers, while a session of the bot is live and after;
//      a person's session at that socket; the model each session runs on; the list changed under a running thread; the
//      person's thread after all that; the first reply of new threads, the bot's and the person's.
//   B  SP_POOL_SIZE=2: the same for a bot's thread that takes a spare, and the first reply from one.
//
// Invariants:
// - The bot's list and the organization's definition have no repository in common to begin with, so that whatever is found of
//   the organization's in the bot's came from where it should not.
// - Each search that finds nothing in the bot's thread is also run in the person's, where it finds what it looks for.
// - What is only in a runner's memory (the Slack token of a person's) is not read here, since the check is not root: it prints
//   the process ids, for someone who is.

import type { ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { botDir } from '../../contracts/host/subject.js';
import { containerName, helperArgs, pidArgs } from '../host/sandbox/podman-args.js';
import type { GatewayToHost, HostToGateway, ModelRoutes } from '../gateway-protocol.js';
import type { Owner } from '../protocol.js';
import { mintId } from '../session-ids.js';
import type { ModelCall } from './sandbox-check-model.js';
import type { SpareKit, SpareThread } from './sandbox-check-spares.js';

type Said = Pick<Extract<GatewayToHost, { t: 'start' }>, 'bot' | 'model'>;

export interface BotKit extends SpareKit {
  /** `said`: what goes beside the spec in the thread's frames; read at each. */
  thread(owner: Owner, n: number, apiId?: string, said?: Said): SpareThread;
  /** The stand-in model's route: a bot's session runs on the one it is sent, never the computer's. */
  route: ModelRoutes['claude'];
  calls(): Promise<ModelCall[]>;
}

const N = Number(process.env.SP_CHECK_N ?? 6);
const POOL = 2;
const BOT_ID = 'cs_sandboxcheckbot';
/** What the bot's own route is known by; the computer's has another. */
const OWN_KEY = 'the-bots-own-route';
const HELLO = { name: 'hello', remote: 'https://github.com/octocat/Hello-World' };
const SPOON = { name: 'spoon', remote: 'https://github.com/octocat/Spoon-Knife' };

const row = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return `p50 ${s[Math.floor((s.length - 1) / 2)]} ms, min ${s[0]}, max ${s.at(-1)}, n=${s.length} [${xs.join(' ')}]`;
};

export async function botChecks(k: BotKit) {
  const { say, check, until, sleep, podman } = k;
  const [PAT, QUINN] = k.people;
  const owner: Owner = { id: `bot:${BOT_ID}`, dir: botDir(BOT_ID), gitName: 'Check Bot', gitEmail: 'bot@example.com' };
  const people = path.join(k.data, 'people');
  const listed = Date.now();
  /** Changed in place: every frame of the bot's threads carries it as it is then. */
  const said: Said & { bot: NonNullable<Said['bot']> } = { bot: { id: BOT_ID, revision: listed, repos: [SPOON] }, model: { ...k.route!, key: OWN_KEY } as Said['model'] };
  let n = 200;
  const botThread = (its: Said = said) => k.thread(owner, n++, mintId('cs'), its);
  const personThread = () => k.thread(PAT, n++);
  const ls = (dir: string) => { try { return readdirSync(dir).filter((x) => !x.startsWith('.')).sort().join(' '); } catch { return ''; } };

  let host: ChildProcess | undefined;
  async function boot(name: string, pool: number) {
    const from = k.events.length;
    host = k.start({ SP_POOL_SIZE: String(pool), SP_IDLE_MS: '600000' });
    const hello = await until(() => k.events.slice(from).find((e): e is Extract<HostToGateway, { t: 'hello' }> => e.t === 'hello'), 60_000);
    check(!!hello?.features?.includes('published-bots'), `host ${name} says it runs published bots: ${hello?.features?.join(' ')}`);
    if (!hello) throw new Error(`host ${name} did not start: nothing more can be checked`);
  }
  async function halt() {
    const h = host;
    if (!h || h.exitCode !== null || h.signalCode) return;
    const gone = new Promise((r) => h.once('exit', r));
    h.kill('SIGTERM');
    await Promise.race([gone, sleep(15_000).then(() => h.kill('SIGKILL'))]);
    await gone;
  }
  const drop = async (ts: SpareThread[]) => {
    for (const t of ts) if (t.id()) await podman(['rm', '--force', '--volumes', containerName(t.id())], 60_000).catch(() => {});
  };
  /** What the host last said it bound a session's runner to. */
  const bound = (sessionId: string) => k.events.filter((e): e is Extract<HostToGateway, { t: 'model-bound' }> => e.t === 'model-bound' && e.sessionId === sessionId).at(-1);
  const pid = async (t: SpareThread) => Number((await podman(pidArgs(t.id()))).trim());

  /** The places inside that hold `word`: every process's environment, its run directory, its files. Not the release, whose sources name the check's own. As the container's root, which reads the session's. */
  const holding = (t: SpareThread, word: string) =>
    t.inside(`for f in /proc/[0-9]*/environ; do tr '\\0' '\\n' <$f 2>/dev/null | grep -q '${word}' && echo $f; done; timeout 60 grep -rIls '${word}' "$SP_RUN" /workspace /clones /home/agent /tmp; true`, '0:0');

  /** What a shell inside the bot's session finds, before it checked anything out; `p` is the person's thread, where the same searches find something. */
  async function contained(b: SpareThread, p: SpareThread, how: string) {
    const mounted = (t: SpareThread) => t.inside("awk '{print $5}' /proc/self/mountinfo | grep -E '^/(workspace|clones)' | sort | tr '\\n' ' '").then((s) => s.trim());
    const [mb, mp] = [await mounted(b), await mounted(p)];
    check(mb === '/workspace' && /\/clones\/hello/.test(mp), `${how}: no clone is mounted in it (${mb}); the person's thread has theirs (${mp})`);
    const others = `grep -c -e '/${PAT.dir}/' -e '/${QUINN.dir}/' /proc/self/mountinfo; timeout 60 find / -name marker-person -not -path '/proc/*' 2>/dev/null | wc -l`;
    const [ob, op] = [await b.inside(others), await p.inside(others)];
    check(ob === '0\n0' && !op.startsWith('0') && !op.endsWith('\n0'), `${how}: no mount of a person's folder and none of the person's files anywhere in it (${JSON.stringify(ob)}; in the person's ${JSON.stringify(op)})`);
    const [hb, hp] = [await holding(b, 'Hello-World'), await holding(p, 'Hello-World')];
    check(hb === '' && hp !== '', `${how}: the organization's repositories are named in no environment and no file of it (${JSON.stringify(hb)}; in the person's ${JSON.stringify(hp.split('\n').slice(0, 4))})`);
    const def = JSON.parse(await b.inside('cat "$SP_DEFINITION"')) as { repos: { name: string }[] };
    check(def.repos.map((r) => r.name).join() === said.bot.repos.map((r) => r.name).join() && Object.keys(def).join() === 'repos', `${how}: its definition is the bot's list and nothing else: ${JSON.stringify(def)}`);
    const slack = await holding(b, 'xoxb-');
    check(slack === '', `${how}: the Slack token is in no environment and no file of it (${JSON.stringify(slack)})`);
    say(`PIDS ${how}: the first process of the bot's container ${await pid(b)}, of the person's ${await pid(p)}`);
  }

  /** One turn in which the stand-in model calls `checkout_repo`: the tool's text. */
  async function checkout(t: SpareThread, repos: string[]) {
    const before = (await k.calls()).length;
    await t.start(`sandbox-check: call checkout_repo ${JSON.stringify({ repos })}`);
    return (await until(async () => (await k.calls()).slice(before).find((c) => c.result !== undefined), 90_000))?.result ?? '(the tool was never called, or its result never reached the model)';
  }

  /** A shell in a helper container of `person`'s, started as the host starts one: what it sees, and its socket's answer to each of `asks`. */
  async function helper(person: string, run: string, asks: object[]) {
    const js = `const net=require("net");(async()=>{for(const a of ${JSON.stringify(asks)})console.log(await new Promise(r=>{const s=net.createConnection(process.env.SP_TOKEN_SOCKET,()=>s.write(JSON.stringify(a)+"\\n"));let b="";s.on("data",d=>b+=d).on("end",()=>r(b.trim())).on("error",e=>r("error "+e.message))}))})()`;
    const out = await podman(helperArgs({ person, people, run, image: k.image, timeoutS: 60, network: false, sh: ['-c', `ls /clones | tr '\\n' ' '; echo; ls -d ${k.run}/helper ${k.run}/helper-bots/* 2>/dev/null | tr '\\n' ' '; echo; node -e '${js}'`] }), 90_000);
    const [clones, runs, ...answers] = out.trimEnd().split('\n');
    return { clones: clones.trim(), runs: runs.trim(), answers };
  }
  const tokenAsks = (from: number) => k.events.slice(from).flatMap((e) => (e.t === 'token' ? [{ session: e.sessionId, repos: e.repos?.join(), kind: e.kind }] : []));

  /** `count` new threads, one at a time: the first reply of each. */
  async function batch(what: string, make: () => SpareThread, pool: number, count = N) {
    const ms: number[] = [];
    const ts: SpareThread[] = [];
    let took = 0;
    for (let i = 0; i < count; i++) {
      if (pool) await full();
      const t = make();
      ts.push(t);
      const d = await t.start();
      if (!d.reply?.ok) check(false, `${what}: start ${i} failed: ${d.reply?.error}`);
      else ms.push(d.ms);
      if (await until(() => k.startEvent(d, 'runner.claimed') ?? k.startEvent(d, 'runner.launched'), 10_000)) took += k.startEvent(d, 'runner.claimed') ? 1 : 0;
    }
    say(`TIMING ${what}: first reply ${row(ms)}`);
    check(took === (pool ? count : 0), `${what}: ${took} of ${count} took a spare`);
    await drop(ts);
  }
  /** The pool is full: as many containers with no record as it holds, each with a Claude Code parked in it, and no more on their way. */
  async function full() {
    const parked = async () => {
      const up = new Set((await podman(['ps', '--format', '{{.Names}}'])).split('\n'));
      const ids = ls(path.join(k.run, 'sandbox')).split(' ').filter((id) => /^[0-9a-f]{16}$/.test(id) && !k.records().get(id) && up.has(containerName(id)));
      const tops = await Promise.all(ids.map((id) => podman(['top', containerName(id), 'args']).catch(() => '')));
      return ids.length === POOL && tops.every((x) => /claude/i.test(x)) ? ids.join() : undefined;
    };
    return until(async () => {
      const a = await parked();
      if (!a) return;
      await sleep(700);
      return (await parked()) === a ? a : undefined;
    }, 120_000);
  }

  try {
    // ==== host A: no spares
    await boot('A', 0);
    const clones = [PAT, QUINN].map((p) => path.join(k.clone(p, 'hello'), '.git', 'worktrees'));
    check(!!(await until(() => (clones.every((c) => existsSync(c)) ? true : undefined), 180_000)), 'the repository of the organization is cloned for both people');
    await sleep(2000);
    const p = personThread();
    const dp = await p.start('!status');
    check(!!dp.reply?.ok, `a person's thread → ok in ${dp.ms} ms (${dp.reply?.error ?? ''})`);
    await p.inside('echo x > /workspace/marker-person; echo x > /workspace/hello/marker-person; echo x > /home/agent/marker-person');

    // ---- refusals
    const unsaid = botThread({ model: k.route });
    const d0 = await unsaid.start();
    check(!d0.reply?.ok && /no bot named/.test(d0.reply?.error ?? '') && !unsaid.id(), `a bot's folder in a frame that names no bot: ${d0.reply?.error}`);
    const wrong = k.thread(PAT, n++, mintId('cs'), said);
    const d00 = await wrong.start();
    check(!d00.reply?.ok && /another's folder/.test(d00.reply?.error ?? '') && !wrong.id(), `a bot in a person's folder: ${d00.reply?.error}`);

    // ---- a bot's session
    const b = botThread();
    const db = await b.start();
    check(!!db.reply?.ok, `the first thread of the bot → ok in ${db.ms} ms (${db.reply?.error ?? ''})`);
    if (!db.reply?.ok) throw new Error('no session of the bot: nothing more can be checked');
    await contained(b, p, 'cold');

    // ---- the model it runs on
    const mb = await until(() => bound(b.sessionId), 10_000);
    const mp = await until(() => bound(p.sessionId), 10_000);
    check(mb?.mode === 'profile' && mb.key === OWN_KEY && mp?.mode === 'profile' && mp.key !== OWN_KEY, `the bot's session runs on the route it was sent, the person's on the computer's: ${mb?.key}, ${mp?.key}`);
    const none = botThread({ bot: said.bot });
    await none.start();
    const mn = await until(() => bound(none.sessionId), 10_000);
    check(mn?.mode === 'refuse', `a session of the bot sent no route has none, not the computer's: ${JSON.stringify(mn)}`);
    await drop([none]);
    const its = path.dirname(k.clone(owner, 'spoon'));
    check(ls(its) === '', `on the host: nothing is cloned for the bot ahead of a checkout (${JSON.stringify(ls(its))})`);

    // ---- what it checks out
    const got = await checkout(b, ['spoon', 'hello', 'octocat/Hello-World']);
    check(/^spoon: checked out/m.test(got) && /^hello: not checked out: no repository/m.test(got) && /^octocat\/Hello-World: not checked out: no repository/m.test(got), `checkout_repo gives the listed repository and refuses the organization's: ${JSON.stringify(got)}`);
    const seen = await b.inside('ls /clones; cd /workspace/spoon && git remote get-url origin && git status --porcelain --branch');
    check(seen.startsWith(`spoon\n${SPOON.remote}\n## `) && ls(its) === 'spoon', `inside, and on the host, the bot has a clone of that one alone: ${JSON.stringify(seen)}, ${JSON.stringify(ls(its))}`);

    // ---- a helper's shell
    const shared = path.join(k.run, 'helper');
    const own = path.join(k.run, 'helper-bots', owner.dir);
    let from = k.events.length;
    const h = await helper(owner.dir, own, [{ repos: ['octocat/Hello-World'] }, { repos: ['octocat/Spoon-Knife', 'octocat/Hello-World'] }, {}, { kind: 'memory-repo' }, { kind: 'opencomputer' }, { kind: 'thread-mirror', repos: ['octocat/Spoon-Knife'] }, { repos: ['octocat/Spoon-Knife'], sessionId: 'cs_other000000000000' }]);
    const asked = tokenAsks(from);
    check(h.answers.length === 7 && h.answers.slice(0, 6).every((a) => /"error"/.test(a) && !/"token"/.test(a)), `the bot's helper refuses a repository off the list, alone or with one on it, no repository, and every other credential: ${h.answers.slice(0, 6).join(' ')}`);
    check(/"token":"ghs_fake/.test(h.answers[6] ?? '') && asked.length === 1 && asked[0]?.session === b.sessionId && asked[0].repos === 'octocat/spoon-knife', `it gets a token for the one on the list, asked of the gateway once, for the bot's session, whichever the helper names: ${JSON.stringify(asked)}`);
    check(h.clones === 'spoon' && h.runs === own, `it sees the bot's clones and the bot's socket, not the people's: ${h.clones}, ${h.runs}`);
    from = k.events.length;
    const hp = await helper(PAT.dir, shared, [{ repos: ['octocat/Hello-World'] }]);
    check(/"token":"ghs_fake/.test(hp.answers[0] ?? '') && hp.runs === shared && tokenAsks(from).every((a) => a.session === undefined), `a person's helper gets its token as before, in no session's name, and sees no bot's socket: ${hp.runs}, ${JSON.stringify(tokenAsks(from))}`);
    const door = path.join(own, 'token.sock');
    const knock = `ls -d ${k.run}/helper-bots 2>/dev/null; grep -c helper-bots /proc/self/mountinfo; node -e 'require("net").createConnection("${door}").on("connect",()=>console.log("reached")).on("error",e=>console.log(e.code))'`;
    const [u, r] = [await p.inside(knock), await p.inside(knock, '0:0')];
    check(existsSync(door) && u === '0\nENOENT' && r === '0\nENOENT', `a person's session cannot reach the bot's socket, as its user or as its container's root: ${JSON.stringify([u, r])}`);

    // ---- the list changes under the running thread
    said.bot = { ...said.bot, revision: listed + 1, repos: [HELLO] };
    const d2 = await b.start();
    check(!!d2.reply?.ok && ls(its) === '', `a newer list without the repository: its clone is gone before the start is answered (${d2.ms} ms, ${JSON.stringify(ls(its))}, ${d2.reply?.error ?? ''})`);
    const h2 = await helper(owner.dir, own, [{ repos: ['octocat/Spoon-Knife'] }]);
    check(/"error"/.test(h2.answers[0] ?? ''), `and its helper refuses it now: ${h2.answers[0]}`);
    said.bot = { ...said.bot, revision: listed, repos: [SPOON] };
    const d3 = await b.start();
    const back = await checkout(b, ['spoon']);
    check(!!d3.reply?.ok && /^spoon: not checked out/m.test(back), `the older list, come late, does not bring it back: ${JSON.stringify(back)}`);
    said.bot = { ...said.bot, revision: listed + 2, repos: [SPOON] };

    // ---- the person's thread on the same host
    const dp2 = await p.start();
    const same = await p.inside('cd /workspace/hello && git status --porcelain --branch && ls /clones && cat /workspace/marker-person');
    const tk = await p.askToken();
    check(!!dp2.reply?.ok && /^## sp\/.*\n\?\? marker-person\nhello\nx$/.test(same) && tk.startsWith('ghs_fake') && k.tokenSessions.at(-1) === p.sessionId, `the person's thread goes on: ok in ${dp2.ms} ms, its worktree, clone and token as they were (${JSON.stringify(same)})`);
    check(!!(await until(async () => (/chat\.postMessage .*cwd/.test(await p.logs()) ? true : undefined))), 'and it answered !status into the fake Slack');

    await batch('no spare, a person, 1 repository', personThread, 0);
    await batch('no spare, the bot', () => botThread(), 0);

    // ---- no session of the bot is live any more: its folder and its records stay
    await drop([b]);
    from = k.events.length;
    const late = await until(async () => {
      const [a] = (await helper(owner.dir, own, [{ repos: ['octocat/Spoon-Knife'] }])).answers;
      return /no session/.test(a ?? '') ? a : undefined;
    }, 30_000);
    check(!!late, `with no live session of the bot its helper gets no token: ${late}`);
    await halt();

    // ==== host B: two spares
    await boot('B', POOL);
    check(!!(await full()), `SP_POOL_SIZE=${POOL}: the pool is full`);
    const p2 = personThread();
    await p2.start();
    await p2.inside('echo x > /workspace/marker-person');
    await full();
    const c = botThread();
    const dc = await c.start();
    check(!!dc.reply?.ok && !!(await until(() => k.startEvent(dc, 'runner.claimed'), 10_000)), `a new thread of the bot takes a spare → ok in ${dc.ms} ms (${dc.reply?.error ?? ''})`);
    await contained(c, p2, 'from a spare');
    const boot1 = readFileSync(path.join(k.run, 'sandbox', c.id(), 'boot.env'), 'utf8');
    check(!/Hello-World|xoxb-/.test(boot1), `its boot.env names neither: ${boot1.split('\n').map((l) => l.split('=')[0]).filter(Boolean).join(' ')}`);
    await batch('spare, a person, 1 repository', personThread, POOL);
    await batch('spare, the bot', () => botThread(), POOL);
  } finally {
    await halt();
  }
}
