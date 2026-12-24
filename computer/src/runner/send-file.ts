// send_file: the agent posts a file into its thread (a screenshot, a chart, a
// generated report), the way a person would drag one into the conversation.
// The runner offers it as an in-process MCP tool next to start_thread; the
// upload goes straight to Slack with the bot token (`files:write`).
//
// Only files under the session's workspace, the temp directory or the
// attachments directory (attachment-dir.ts: a file a person attached can be
// posted back) can be sent, so a prompt cannot talk the agent into posting
// host files such as credentials into a channel.

import { readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attachmentsRoot } from './attachment-dir.js';
import { tool } from './tool.js';
import { z } from 'zod';

export const SEND_FILE_TOOL = 'mcp__calvin__send_file';
const MAX_BYTES = 100 * 1024 * 1024;
/** Bounds uploads per runner; a loop that posts files would flood the thread. */
const MAX_FILES = 50;

export interface FileUpload {
  path: string;
  filename: string;
  title?: string;
  comment?: string;
  altText?: string;
}

/** What a posted file was, for telemetry (work 063): never its name or content. */
export interface Posted {
  kind: 'image' | 'video' | 'pdf' | 'text' | 'other';
  bytes: number;
  source: 'tool' | 'script';
  /** From the call to the upload confirmed, ms: Slack's "item shown" (design 022, 8.2). */
  ms?: number;
}

const KINDS: [Posted['kind'], RegExp][] = [
  ['image', /\.(png|jpe?g|gif|webp|svg|bmp)$/i],
  ['video', /\.(mp4|webm|mov|gif)$/i],
  ['pdf', /\.pdf$/i],
  ['text', /\.(txt|md|log|csv|json|ya?ml|html?)$/i],
];
export const kindOf = (file: string): Posted['kind'] => KINDS.find(([, re]) => re.test(file))?.[0] ?? 'other';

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

/**
 * Posts one checked file; shared by the tool and the `calvin-send-file` command
 * (send-file-socket.ts), so both count against one limit. `leaks` names a secret
 * the file holds; `posted` reports each success (telemetry). Relative paths
 * resolve against `base`, the caller's directory. Never throws: every failure
 * is a reason the model or script can read.
 */
export function fileSender(
  cwd: string,
  upload: (f: FileUpload) => Promise<void>,
  leaks: (data: Buffer) => string | undefined = () => undefined,
  posted: (p: Posted) => void = () => {},
  /** Slack says the file was posted to the thread. An app session says it is a result, not a picture above the text. */
  said: (filename: string) => string = (filename) => `Posted ${filename} to the thread.`,
) {
  let sent = 0;
  return async ({ path: file, comment, title, alt_text }: SendArgs, base = cwd, source: Posted['source'] = 'tool'): Promise<{ ok: boolean; text: string }> => {
    const called = performance.now();
    const fail = (text: string) => ({ ok: false, text });
    if (sent >= MAX_FILES) return fail(`this session already sent ${MAX_FILES} files; ask the person before sending more`);
    sent++; // counted before the upload, so concurrent posts cannot pass the limit together
    try {
      const { abs, size } = await checkSendable(cwd, path.resolve(base, file.trim()));
      const leaked = leaks(await readFile(abs));
      if (leaked) return (sent--, fail(`the file contains the value of the secret $${leaked}; not posted`));
      await upload({ path: abs, filename: path.basename(abs), title, comment, altText: alt_text });
      posted({ kind: kindOf(abs), bytes: size, source, ms: Math.round(performance.now() - called) });
      return { ok: true, text: said(path.basename(abs)) };
    } catch (e: any) {
      sent--;
      const code = e?.data?.error ?? e?.message ?? String(e);
      const hint = code === 'missing_scope' ? ' (the Slack app needs the files:write scope; reinstall it)' : '';
      return fail(`could not post the file: ${code}${hint}`);
    }
  };
}

/** What `send_file` tells the model on a session with no Slack thread: the file is a result, not a picture in the message. */
export const appFilePosted = (name: string) =>
  `Added ${name} as a result on this thread. The person opens it from the thread's results; it is not inserted into your message. Do not say you posted it above. It has no URL: asked for a link, say it is in the thread's results, and never write one (an app.opencomputer.dev/workspace/... address does not exist).`;

export type FileSender = ReturnType<typeof fileSender>;

/** The tool over `send`. */
export function sendFileTool(send: FileSender) {
  return tool(
    'send_file',
    'Give the person a file: an image (PNG, JPEG, GIF, WebP render inline), a PDF, a log, any file. In a Slack thread it is ' +
      'posted into the thread; in the app it becomes a result on the thread the person opens and downloads. Use it to show ' +
      'screenshots, rendered charts or diagrams, or generated artifacts, and whenever the person asks for a file or a download link. ' +
      'It is the only way to hand over a file: never upload a file or its contents to an outside host (tmpfiles.org, transfer.sh, ' +
      '0x0.st, file.io, a pastebin, a gist, an image host) to make a link, since that publishes the person\'s files. ' +
      'The file must be inside the workspace or the temp directory; save it there first. ' +
      'From a script that renders, `calvin-send-file <path> [comment]` posts the same way without a step of yours in between.',
    {
      path: z.string().describe('Path of the file, absolute or relative to the working directory'),
      comment: z.string().max(3000).optional().describe('Optional message posted with the file (Slack markdown)'),
      title: z.string().max(200).optional().describe('Optional title; defaults to the file name'),
      alt_text: z.string().max(1000).optional().describe('Optional description of an image, for screen readers'),
    },
    async (args) => {
      const r = await send(args);
      return { content: [{ type: 'text' as const, text: r.text }], ...(r.ok ? {} : { isError: true }) };
    },
    { alwaysLoad: true },
  );
}
