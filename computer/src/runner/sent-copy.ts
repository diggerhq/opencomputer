// The copy of a sent file (design 022 5.1): one pass over the file as a stream
// does the leak check, chunk by chunk with an overlap, and writes a copy under
// `.sent/<id>/` in the workspace. The uploads read the copy, never the
// original, so a file the agent overwrites right after sending is sent as it
// was checked, and an upload can start again after a restart.
//
// Invariants:
// - a leak leaves nothing behind: the partial copy is removed before the
//   caller hears of it;
// - the copy is complete or absent: written to a temp name, renamed into place;
// - `.sent/` never shows in git (`.sent/.gitignore` is `*`), and a copy stays
//   until its row is readable or failed (`dropCopy`); `meta.json` beside it
//   says what was shared, so a runner started on the same disk re-drives it.
//
// The directory is named by the attachment's id, not the file's hash as 022
// sketches: the re-drive on start finds its work by listing `.sent/` and needs
// the id for the store's calls (logged in work 150).

import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { isId } from '../session-ids.js';

/** Names the secret a buffer holds; `longest` bounds a value's bytes, the overlap between chunks. */
export interface Leaks {
  foundIn(data: Buffer): string | undefined;
  longest(): number;
}

/** A copy without its `meta.json` this long is one cut short, not one a send is still writing. */
const STALE_MS = 5 * 60_000;

export const sentDir = (cwd: string) => path.join(cwd, '.sent');

/**
 * Checks `abs` (and `extra`, the comment, title and alt text) for a secret and copies it to `.sent/<id>/<name>`.
 * Resolves with the copy's path and size (counted as it was copied: a file still being written is recorded as copied),
 * or with the secret's name when one is found (and then nothing is kept).
 */
export async function checkAndCopy(abs: string, cwd: string, id: string, extra: string, leaks?: Leaks): Promise<{ copy: string; bytes: number } | { leaked: string }> {
  const inExtra = extra && leaks?.foundIn(Buffer.from(extra));
  if (inExtra) return { leaked: inExtra };
  const root = sentDir(cwd);
  const dir = path.join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(root, '.gitignore'), '*\n');
  const tmp = path.join(dir, '.partial');
  const keep = Math.max(0, (leaks?.longest() ?? 0) - 1);
  let tail = Buffer.alloc(0);
  let leaked: string | undefined;
  let bytes = 0;
  const check = new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length;
      if (leaks) {
        const window = tail.length ? Buffer.concat([tail, chunk]) : chunk;
        leaked = leaks.foundIn(window);
        if (leaked) return done(new Error('leak'));
        tail = keep ? Buffer.from(window.subarray(Math.max(0, window.length - keep))) : tail;
      }
      done(null, chunk);
    },
  });
  try {
    await pipeline(createReadStream(abs, { highWaterMark: 1 << 20 }), check, createWriteStream(tmp));
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    if (leaked) return { leaked };
    throw e;
  }
  const copy = path.join(dir, path.basename(abs));
  await rename(tmp, copy);
  return { copy, bytes };
}

/** What a copy was shared as, kept beside it for the re-drive on start. */
export interface SentMeta {
  attachmentId: string;
  eventId: string;
  turnId: string | null;
  name: string;
  mimetype: string;
  bytes: number;
  /** The session that shared it: a copy on a disk another session starts on (a fork) is not its to upload. Absent before piece 4's review. */
  sessionId?: string;
  /** Set when a start re-drove it: the next start fails the row instead (sent-redrive.ts). */
  redriven?: boolean;
  /**
   * A person's Slack file (slack-files.ts, design 022 5.3): who posted it, where it came from, and Slack's ids for a
   * deletion there. The store's create carries them; absent for a file the agent sent.
   */
  author?: string | null;
  external?: { surfaceId: string; url: string };
  slack?: { fileId: string; messageTs: string };
}

export const writeMeta = (copy: string, m: SentMeta) => writeFile(path.join(path.dirname(copy), 'meta.json'), JSON.stringify(m));

/** Every copy still under `.sent/` with what it was shared as. */
const plainName = (n: unknown): n is string => typeof n === 'string' && n !== '' && n !== '.' && n !== '..' && n === path.basename(n) && !n.includes('\\');

export async function listCopies(cwd: string): Promise<{ copy: string; meta: SentMeta }[]> {
  const root = sentDir(cwd);
  const out: { copy: string; meta: SentMeta }[] = [];
  for (const id of await readdir(root).catch(() => [] as string[])) {
    if (!isId('at', id)) continue; // `.gitignore`, and the hash-named copies earlier Work results point at
    const meta = await readFile(path.join(root, id, 'meta.json'), 'utf8').then((t) => JSON.parse(t) as SentMeta).catch(() => undefined);
    // `name` is read from disk: only a plain file name, so the copy, and the directory dropCopy removes, stay in `.sent/<id>/`.
    if (meta?.attachmentId === id && plainName(meta.name)) {
      out.push({ copy: path.join(root, id, meta.name), meta });
      continue;
    }
    const at = (await stat(path.join(root, id)).catch(() => undefined))?.mtimeMs ?? 0;
    if (Date.now() - at >= STALE_MS) await rm(path.join(root, id), { recursive: true, force: true }).catch(() => {}); // a copy cut short, or no copy at all
  }
  return out;
}

/** The copy is no longer needed: its row is readable or failed. */
export const dropCopy = (copy: string) => rm(path.dirname(copy), { recursive: true, force: true }).catch(() => {});
