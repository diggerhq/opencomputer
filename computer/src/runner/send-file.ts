// send_file: the agent gives the person a file (a screenshot, a chart, a
// generated report), the way a person would drag one into the conversation.
// The runner offers it as an in-process MCP tool next to start_thread.
//
// Recorded first, uploaded after (design 022 5.1): one pass over the file
// checks it for secrets and copies it under `.sent/<id>/` (sent-copy.ts); the
// session's log gets `attachment.shared` (api/files.ts), and the app draws the
// file from that record; then the copy goes to the store (store-upload.ts) and,
// when connected, to Slack, as send-file-deliver.ts orders them. The answer
// names each surface's outcome.
//
// Only files under the session's workspace, the temp directory or the
// attachments directory (attachment-dir.ts: a file a person attached can be
// posted back) can be sent, so a prompt cannot talk the agent into posting
// host files such as credentials into a channel.

import * as tools from '../../contracts/slack/tool-titles.js';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { log } from '../log.js';
import { mintId } from '../session-ids.js';
import type { FileLog, SharedData } from './api/files.js';
import { attachmentsRoot } from './attachment-dir.js';
import type { CloudApi } from './cloud.js';
import { deliver, slackClause, storeClause, type SurfaceUpload } from './send-file-deliver.js';
import { checkAndCopy, dropCopy, type Leaks, type SentMeta, writeMeta } from './sent-copy.js';
import { uploadToStore } from './store-upload.js';
import { tool } from './tool.js';

export const SEND_FILE_TOOL = tools.SEND_FILE_TOOL;
/** The store's limit for one file (design 022 5.1); the leak check reads a stream, so size no longer costs memory. */
const MAX_BYTES = 1024 * 1024 * 1024;
/** Bounds uploads per runner; a loop that posts files would flood the thread. */
const MAX_FILES = 50;

export interface FileUpload {
  path: string;
  filename: string;
  title?: string;
  comment?: string;
  altText?: string;
  bytes: number;
  /** The `attachment.shared` data as the log stored it (after its redaction): Slack's calls are built from it (022 8.1). */
  shared?: SharedData;
}

/** What a posted file was, for telemetry (work 063): never its name or content. */
export interface Posted {
  kind: 'image' | 'video' | 'pdf' | 'text' | 'other';
  bytes: number;
  source: 'tool' | 'script';
  /** From the call to the primary surface's upload confirmed, ms: "item shown" (design 022, 8.2). */
  ms?: number;
  /** Each step's time, ms, for work 150's measures: the copy, each surface's upload, the store's three calls. */
  steps?: Record<string, number>;
  /** When each happened (epoch ms; design 029, 0c): asked for, checked and copied, shown in Slack, readable from the store. */
  at?: { called: number; copied?: number; slack_shown?: number; store_ready?: number };
}

const KINDS: [Posted['kind'], RegExp][] = [
  ['image', /\.(png|jpe?g|gif|webp|svg|bmp)$/i],
  ['video', /\.(mp4|webm|mov|gif)$/i],
  ['pdf', /\.pdf$/i],
  ['text', /\.(txt|md|log|csv|json|ya?ml|html?)$/i],
];
export const kindOf = (file: string): Posted['kind'] => KINDS.find(([, re]) => re.test(file))?.[0] ?? 'other';

const TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  bmp: 'image/bmp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', pdf: 'application/pdf', txt: 'text/plain',
  md: 'text/markdown', log: 'text/plain', csv: 'text/csv', json: 'application/json', yaml: 'application/yaml',
  yml: 'application/yaml', html: 'text/html', htm: 'text/html', zip: 'application/zip',
};
/** A file's media type by its extension; `application/octet-stream` when not known. */
export const mimeOf = (file: string): string => TYPES[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';

/** Resolves `file` to a real path inside the workspace, the temp directory or `attachments`, or throws why it cannot be sent. */
export async function checkSendable(cwd: string, file: string, attachments = attachmentsRoot()): Promise<{ abs: string; size: number }> {
  const abs = await realpath(path.resolve(cwd, file)).catch(() => {
    throw new Error(`no such file: ${file}`);
  });
  const roots = await Promise.all([cwd, os.tmpdir(), attachments].map((r) => realpath(r).catch(() => r)));
  if (!roots.some((r) => abs.startsWith(r + path.sep)))
    throw new Error(`only files inside the workspace (${cwd}), ${os.tmpdir()} or ${attachments} can be sent: ${file}`);
  const st = await stat(abs);
  if (!st.isFile()) throw new Error(`not a regular file: ${file}`);
  if (st.size === 0) throw new Error(`file is empty: ${file}`);
  if (st.size > MAX_BYTES) throw new Error(`too large (${st.size} bytes, limit ${MAX_BYTES}): ${file}`);
  return { abs, size: st.size };
}

export interface SendArgs {
  path: string;
  comment?: string;
  title?: string;
  alt_text?: string;
}

/** What the sender reaches; the log, the store and the secrets are read at each call (the API attaches after the start). */
export interface SendDeps {
  cwd: string;
  /** Slack's upload, below the message before it; absent: no Slack thread. */
  slack?: (f: FileUpload) => Promise<void>;
  /** A note posted in Slack for a file Slack does not take; resolves whether it links to the app. */
  slackLink?: (f: FileUpload) => Promise<boolean>;
  log?: () => FileLog | undefined;
  /** The public API with the session's key: the store's calls. */
  api?: () => CloudApi | undefined;
  leaks?: () => Leaks | undefined;
  /** Telemetry (work 063), once every upload settled. */
  posted?: (p: Posted) => void;
  /** One line for the agent, with its next input: an upload that failed after the answer. */
  late?: (line: string) => void;
  /** Uploads running, for the idle report: +1 when one starts, -1 when it settles. */
  uploading?: (delta: 1 | -1) => void;
}

/**
 * Sends one checked file; shared by the tool and the `calvin-send-file` command (send-file-socket.ts), so both count
 * against one limit. Relative paths resolve against `base`, the caller's directory. `callId` is the tool call's (null
 * from a script). Never throws: every failure is a reason the model or script can read.
 */
export function fileSender(d: SendDeps) {
  let sent = 0;
  return async (
    { path: file, comment, title, alt_text }: SendArgs,
    base = d.cwd,
    source: Posted['source'] = 'tool',
    callId: string | null = null,
  ): Promise<{ ok: boolean; text: string }> => {
    const called = performance.now();
    const at: NonNullable<Posted['at']> = { called: Date.now() };
    const fail = (text: string) => ({ ok: false, text });
    if (sent >= MAX_FILES) return fail(`this session already sent ${MAX_FILES} files; ask the person before sending more`);
    sent++; // counted before the upload, so concurrent posts cannot pass the limit together
    try {
      const { abs } = await checkSendable(d.cwd, path.resolve(base, file.trim()));
      const name = path.basename(abs);
      const files = d.log?.();
      // A retried call shares nothing new (022 5.1: idempotent from the log); the re-drive finishes its store upload.
      if (callId && files?.find(callId)) return (sent--, { ok: true, text: `Sent ${name}; this call shared it already.` });
      const id = mintId('at');
      const c = await checkAndCopy(abs, d.cwd, id, [comment, title, alt_text].filter(Boolean).join('\n'), d.leaks?.());
      if ('leaked' in c) return (sent--, fail(`the file contains the value of the secret $${c.leaked}; not posted`));
      const size = c.bytes; // as copied: the size recorded and uploaded is the copy's
      const steps: Record<string, number> = { copy: Math.round(performance.now() - called) };
      at.copied = Date.now();
      const mimetype = mimeOf(name);
      // Work 150's measure: is tool.started always in the log before the handler runs?
      if (callId && files && !files.started(callId)) log.info(`send_file: ${callId} ran before its tool.started was recorded`);
      const shared = files?.record({
        attachment: { id, name, mimetype, bytes: size, external: null },
        caption: comment ?? null,
        title: title ?? null,
        alt: alt_text ?? null,
        callId,
      });
      const meta: SentMeta | undefined = shared && { attachmentId: id, eventId: shared.eventId, turnId: shared.turnId, name, mimetype, bytes: size, sessionId: files?.sessionId };
      if (meta) await writeMeta(c.copy, meta);
      const f: FileUpload = { path: c.copy, filename: name, title, comment, altText: alt_text, bytes: size, shared: shared?.data };
      const surfaces: SurfaceUpload[] = [];
      const slack = d.slack;
      if (slack) surfaces.push({ name: 'Slack', run: () => slackClause(size, () => slack(f).then(() => void (at.slack_shown = Date.now())), () => d.slackLink?.(f) ?? Promise.resolve(false)) });
      const api = d.api?.();
      // The store's row is settled (stored, or failed with a reason); not when `fail` itself did not land.
      let rowSettled = true;
      if (meta && api && files) {
        rowSettled = false;
        surfaces.push({
          name: 'App',
          run: async () => {
            const o = await uploadToStore(api, files.sessionId, meta, c.copy);
            rowSettled = o.ok || o.rowFailed;
            if (o.ok) at.store_ready = Date.now();
            if (o.ok) Object.assign(steps, { store_create: o.ms.create, store_bytes: o.ms.bytes, store_complete: o.ms.complete });
            return storeClause(o);
          },
        });
      }
      if (!surfaces.length) {
        sent--;
        await dropCopy(c.copy);
        // The recorded event stays with no row; the app says "not available" after ten minutes.
        if (shared) log.warn(`send_file: ${id} recorded but not uploaded: no store and no Slack`);
        return fail(`could not send ${name}: ${shared ? 'the app cannot reach the store' : "the session's log did not record it"}, and there is no Slack thread`);
      }
      d.uploading?.(1);
      const { answer, done } = await deliver(surfaces, size, c.copy, (clause) => d.late?.(`send_file: ${name} was not shown everywhere after all. ${clause}.`), {
        keepCopy: () => !rowSettled,
      });
      void done
        .then((all) => {
          for (const [i, s] of surfaces.entries()) steps[s.name.toLowerCase()] = all[i].ms;
          if (!all.some((s) => s.ok)) return;
          // "Item shown" is the primary's time, only when the primary showed it.
          d.posted?.({ kind: kindOf(abs), bytes: size, source, ...(all[0]?.ok ? { ms: steps.copy + all[0].ms } : {}), steps, at });
        })
        .catch(() => {})
        .finally(() => d.uploading?.(-1));
      if (!answer.ok) sent--;
      const text = [`Sent ${name}.`, ...answer.clauses.map((x) => `${x}.`)].join(' ');
      return answer.ok ? { ok: true, text } : fail(text);
    } catch (e: any) {
      sent--;
      return fail(`could not send the file: ${e?.message ?? String(e)}`);
    }
  };
}

export type FileSender = ReturnType<typeof fileSender>;

/** The tool over `send`. */
export function sendFileTool(send: FileSender) {
  return tool(
    'send_file',
    'Give the person a file: an image (PNG, JPEG, GIF, WebP render inline), a PDF, a log, any file, up to 1 GiB. It appears ' +
      'in the conversation below what you wrote before it, wherever the person reads it. Use it to show ' +
      'screenshots, rendered charts or diagrams, or generated artifacts, and whenever the person asks for a file or a download link. ' +
      'It is the only way to hand over a file: never upload a file or its contents to an outside host (tmpfiles.org, transfer.sh, ' +
      '0x0.st, file.io, a pastebin, a gist, an image host) to make a link, since that publishes the person\'s files. ' +
      'The file must be inside the workspace or the temp directory; save it there first. ' +
      'From a script that renders, `calvin-send-file <path> [comment]` posts the same way without a step of yours in between.',
    {
      path: z.string().describe('Path of the file, absolute or relative to the working directory'),
      comment: z.string().max(3000).optional().describe('Optional message shown with the file (Markdown)'),
      title: z.string().max(200).optional().describe('Optional title; defaults to the file name'),
      alt_text: z.string().max(1000).optional().describe('Optional description of an image, for screen readers'),
    },
    async (args, call) => {
      const r = await send(args, undefined, 'tool', call?.id ?? null);
      return { content: [{ type: 'text' as const, text: r.text }], ...(r.ok ? {} : { isError: true }) };
    },
    { alwaysLoad: true },
  );
}
