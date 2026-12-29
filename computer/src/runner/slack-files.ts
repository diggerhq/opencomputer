// People's Slack files in the record (design 022 5.3, work 150 piece 8): a
// file a person posted in Slack gets an entry on its message's
// `message.received`, which the app draws as a link to the file in Slack, and
// is copied into the attachments' store when the agent takes the turn it
// arrived with. The copy is piece 4's uploader: a copy under `.sent/<id>/`,
// `uploadToStore`, and the re-drive on start.
//
// Invariants:
// - every file of the message gets an entry when the message names the Slack
//   surface it came from and Slack gave the file a page (`permalink`);
//   without both there is nothing the entry could say, and none is made;
// - only the message's own files and those of the thread's held messages are
//   copied; a file of a linked or forwarded message (another conversation, or
//   the replies above a mention) gets an entry and is never copied, so nobody
//   reads through the session what a channel they are not in holds;
// - "takes the turn" is the agent's first reply text or tool call after the
//   message arrived, or, for a steered message, after the harness took it in
//   (api/person-files.ts `TakenFiles`); a turn that ends before either (silent,
//   cancelled, failed) copies nothing, and its chips stay links, also when a
//   later message points at them;
// - a file that cannot be downloaded makes no row, nor one the organization
//   refuses (`slackFiles: 'link'`, a 403 `slack_files_link`): the chip stays
//   the link; a failed upload fails its row, as piece 4's do;
// - the leak check does not run: it guards what the agent publishes, and this
//   is what a person posted.

import { copyFile, link, mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { slackHosted } from '../../contracts/slack/file-hosts.js';
import type { LinkedMessage } from '../links.js';
import { log } from '../log.js';
import type { SlackFile } from '../protocol.js';
import { mintId } from '../session-ids.js';
import { LIMITS } from './attachment-download.js';
import { fetchAttachments, fileOf, httpReason, type Open, type PassedFile, safeName } from './attachments.js';
import type { CloudApi } from './cloud.js';
import type { PersonFile, Waiting } from './api/person-files.js';
import type { SentFrom } from './api/tap.js';
import { mimeOf } from './send-file.js';
import { dropCopy, sentDir, writeMeta, type SentMeta } from './sent-copy.js';
import { uploadToStore } from './store-upload.js';

/** What a Slack turn carries of its files (api.ts `SlackTurn`). */
interface SlackFiles {
  ts: string;
  files?: SlackFile[];
  context?: { ok: boolean; context?: boolean; messages?: LinkedMessage[]; attached?: SlackFile[] }[];
  linked?: { ok: boolean; attached?: SlackFile[] }[];
}

/** Slack's file ids, as the store keeps them for a deletion. */
const SLACK_FILE_ID = /^[A-Z0-9]{1,32}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,8}$/;
const PERMALINK_MAX = 2048;

/** A person's `by` from the actor of the message (`usr_…`, or `slack:<team>:<user>` with no account here); null otherwise. */
export function authorOf(actorId: string | undefined): string | null {
  return actorId && (/^usr_[0-9a-z]{1,64}$/.test(actorId) || /^slack:[^:\s]{1,64}:[A-Z0-9]{1,32}$/.test(actorId)) ? `user:${actorId}` : null;
}

/** A `by` the Slack actor gave for a held message, when it is one the store takes. */
const heldAuthor = (by: string | undefined): string | null => (by?.startsWith('user:') ? authorOf(by.slice(5)) : null);

/**
 * The entries of a Slack turn's files, the message's own first. `surfaceId`: the Slack surface it came from (the `api`
 * frame's); `author`: the message's poster. Each file once.
 */
export function personFiles(m: SlackFiles, surfaceId: string | undefined, author: string | null): PersonFile[] {
  if (!surfaceId) return [];
  const seen = new Set<string>();
  const out: PersonFile[] = [];
  const add = (f: SlackFile, copy?: Omit<NonNullable<PersonFile['copy']>, 'file'>) => {
    const url = f.permalink;
    if (!f.id || seen.has(f.id) || !url || !url.startsWith('https://') || url.length > PERMALINK_MAX || /\s/.test(url)) return;
    seen.add(f.id);
    const name = safeName(f.name, f.id);
    const ref = { id: mintId('at'), name, mimetype: f.mimetype || mimeOf(name), bytes: typeof f.size === 'number' ? f.size : null, external: { surfaceId, url } };
    const copyable = copy && SLACK_FILE_ID.test(f.id) && SLACK_TS.test(copy.messageTs);
    out.push({ ref, ...(copyable ? { copy: { file: f, ...copy } } : {}) });
  };
  for (const f of m.files ?? []) add(f, { author, messageTs: m.ts });
  for (const c of m.context ?? []) {
    if (!c.ok || !c.context) continue;
    for (const msg of c.messages ?? []) for (const f of msg.slackFiles ?? []) add(f, { author: heldAuthor(msg.by), messageTs: msg.ts });
  }
  // Files of another conversation (a link, a forward, the replies above a mention): an entry, never a copy.
  for (const l of m.linked ?? []) if (l.ok) for (const f of l.attached ?? []) add(f);
  return out;
}

/** `from` with the turn's file entries, when it has any (design 022 5.3). */
export function withPersonFiles<F extends Pick<SentFrom, 'surfaceId' | 'actor' | 'personFiles'>>(m: SlackFiles, from: F): F {
  const people = personFiles(m, from.surfaceId, authorOf(from.actor?.id));
  return people.length ? { ...from, personFiles: people } : from;
}

export interface CopyDeps {
  cwd: () => string;
  sessionId: () => string | undefined;
  api: () => CloudApi | undefined;
  /** The session's attachments directory: a file the message's download put there is not fetched again. */
  dir: () => string;
  /** Uploads running, for the idle report. */
  uploading?: (delta: 1 | -1) => void;
  /** The store retries' wait; tests pass one that does not. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Whether the store last refused a person's file because the organization keeps them in Slack (`slackFiles: 'link'`).
 * Nothing tells a runner the setting, so it learns it from that answer, and unlearns it from a copy that is taken:
 * while it holds, no file is downloaded for a copy nobody will read. A file the message's own download put here is
 * still offered, which costs one refused call and is how a change back to `copy` is seen.
 */
let inSlack = false;
export const keptInSlack = () => inSlack;

/** Copies taken files into the store, off the turn; resolves when every one has settled. Never throws. */
export async function copyPersonFiles(files: Waiting[], d: CopyDeps): Promise<void> {
  const api = d.api();
  const sessionId = d.sessionId();
  if (!files.length) return;
  if (!api || !sessionId) return void log.warn(`slack files: ${files.length} not copied: no session API here`);
  await Promise.all(files.map((w) => copyOne(w, api, sessionId, d)));
}

async function copyOne({ file, eventId, turnId }: Waiting, api: CloudApi, sessionId: string, d: CopyDeps): Promise<void> {
  const { ref, copy } = file;
  if (!copy) return;
  d.uploading?.(1);
  let at: string | undefined;
  let settled = false;
  const base = { attachmentId: ref.id, eventId, turnId, name: ref.name, mimetype: ref.mimetype };
  try {
    if (inSlack && !(await stat(fileOf(d.dir(), copy.file)).catch(() => undefined))) return void log.info(`slack files: ${ref.id} not downloaded: the organization keeps people's files in Slack`);
    const local = await downloaded(copy.file, d);
    // No row: the chip stays the link to Slack, as under `slackFiles: link`, which the runner cannot tell from here.
    if ('error' in local) return void log.info(`slack files: ${ref.id} not copied from Slack: ${local.error}`);
    const meta: SentMeta = { ...base, sessionId, bytes: local.bytes, author: copy.author, external: ref.external, slack: { fileId: copy.file.id, messageTs: copy.messageTs } };
    at = await stage(local.path, d.cwd(), meta);
    const o = await uploadToStore(api, sessionId, meta, at, { sleep: d.sleep });
    settled = o.ok || o.rowFailed;
    if (o.ok) inSlack = false;
    else if (o.kept) inSlack = true;
    if (!o.ok) log.info(`slack files: ${ref.id} not copied: ${o.reason}`);
  } catch (e: any) {
    log.warn(`slack files: ${ref.id} not copied:`, e?.message ?? e);
  } finally {
    // A row stored or failed needs the copy no more; one left uploading keeps it for piece 4's re-drive (sent-redrive.ts).
    if (at && settled) await dropCopy(at);
    d.uploading?.(-1);
  }
}

/** The file on disk, as the message's download left it (or finishes it): its path and size, or why not. */
async function downloaded(f: PassedFile, d: CopyDeps): Promise<{ path: string; bytes: number } | { error: string }> {
  const [a] = await fetchAttachments([f], { slack: byPass(d.api(), d.sessionId()) }, d.dir());
  if (!a?.path) return { error: a?.error ?? 'no download' };
  if (a.pending) await a.pending;
  const st = await stat(a.path).catch(() => undefined);
  return st ? { path: a.path, bytes: st.size } : { error: 'the download did not finish' };
}

/** A Slack file's fetch: its pass, for the bytes, at the session's own route. The API asks Slack, and checks what it answers; this machine never does. */
export const byPass = (api: CloudApi | undefined, sessionId: string | undefined) => (f: PassedFile): Open => {
  const { pass } = f;
  const stream = api?.stream;
  if (!stream || !sessionId) throw new Error('no session credential');
  if (!pass) throw new Error(noPass(f));
  return async (signal) => {
    const r = await stream(`/sessions/${encodeURIComponent(sessionId)}/slack-file`, { pass }, signal);
    // Its message, which says what a person can do about it (a missing scope).
    if (!r.ok) throw new Error(await httpReason(r, 'message'));
    return r;
  };
};

/** Why a file came with no pass. The platform makes one for every file on Slack's hosts, so for one of those it is the platform that did not. */
function noPass(f: SlackFile): string {
  const url = f.url_private_download ?? f.url_private;
  if (!url) return 'Slack gave no address for it';
  if (slackHosted(url)) return 'the platform sent no pass to download it with: it could not make one, or is older than this machine';
  return `it is not kept in Slack${URL.canParse(url) ? ` but at ${new URL(url).host}` : ''}, so only its link can be had`;
}

/** `m` with each file's pass on the file itself, so it goes wherever the file does. */
export function withPasses<M extends SlackFiles>(m: M, passes: Record<string, string> = {}): M {
  const passed = (f: SlackFile): PassedFile => (passes[f.id] ? { ...f, pass: passes[f.id] } : f);
  const held = (msg: LinkedMessage) => (msg.slackFiles ? { ...msg, slackFiles: msg.slackFiles.map(passed) } : msg);
  return {
    ...m,
    ...(m.files && { files: m.files.map(passed) }),
    ...(m.context && { context: m.context.map((c) => (c.messages ? { ...c, messages: c.messages.map(held) } : c)) }),
  };
}

/**
 * The files of the messages held for the thread since its last turn that are downloaded as the message arrives: the
 * newest that fit `room` together, by the sizes Slack gave (one with none counts as the largest a download may be).
 * Anyone in the thread can have a message held, forty of them, so what they attached is bounded here: by the
 * directory's own bound, which the download does not apply to the files it was asked for, less what the message's own
 * files (`own`) take, so that these never push one of those out. None while the organization keeps files in Slack.
 */
export function heldFiles(m: SlackFiles, own: PassedFile[] = [], room = LIMITS.dirBytes): PassedFile[] {
  if (inSlack) return [];
  const sizeOf = (f: PassedFile) => f.size ?? LIMITS.maxBytes;
  room -= own.reduce((n, f) => n + sizeOf(f), 0);
  const all = (m.context ?? []).flatMap((c) => (c.ok ? (c.messages ?? []).flatMap((msg) => msg.slackFiles ?? []) : []));
  let left = room;
  const fits = all.toReversed().filter((f) => (left -= sizeOf(f)) >= 0);
  if (fits.length < all.length) log.info(`slack files: ${all.length - fits.length} of ${all.length} held files not downloaded: over ${room} bytes together`);
  return fits.reverse();
}

/** The copy the upload reads, under `.sent/<id>/` with what it is (sent-copy.ts), so the re-drive on start finds it. */
async function stage(file: string, cwd: string, meta: SentMeta): Promise<string> {
  const root = sentDir(cwd);
  const dir = path.join(root, meta.attachmentId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(root, '.gitignore'), '*\n');
  const at = path.join(dir, meta.name);
  // A hard link when both are on one volume: the bytes never change (attachments.ts), so nothing is read twice.
  await link(file, at).catch(() => copyFile(file, at));
  await writeMeta(at, meta);
  return at;
}
