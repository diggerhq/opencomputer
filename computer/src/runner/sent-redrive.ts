// The re-drive on start (design 022 5.1): a runner that stopped mid-upload
// (a suspend, a crash, an idle exit) finishes its shared files' store uploads
// when it starts again, so the app's placeholder resolves.
//
// Invariants:
// - a copy under `.sent/<id>/` is a file whose store row may not be readable:
//   it is uploaded again (the store's PUT is idempotent by id, so a row that is
//   ready already costs one call), once per start, and at most twice in all;
//   a second re-drive fails the row instead, so a file that cannot land does
//   not keep a machine awake on every start;
// - a file the log's last turns shared whose copy is gone and whose row is
//   absent or still uploading is failed, so the app says so instead of waiting;
// - Slack is not re-driven: an upload cut short there cannot be told from one
//   that landed, and a second post would show the file twice.

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { log } from '../log.js';
import type { FileLog } from './api/files.js';
import type { CloudApi } from './cloud.js';
import { dropCopy, listCopies, type SentMeta } from './sent-copy.js';
import { failRow, uploadToStore } from './store-upload.js';

const enc = encodeURIComponent;

/** Re-drives the store uploads of `cwd`'s copies for `files`'s session; `uploading` counts them for the idle report. */
export async function redriveSent(cwd: string, files: FileLog, api: CloudApi, uploading: (d: 1 | -1) => void = () => {}): Promise<void> {
  const copies = await listCopies(cwd);
  const rows = await api
    .call('GET', `/sessions/${enc(files.sessionId)}/attachments`)
    .then((r) => new Map<string, string>((r?.attachments ?? []).map((a: { id: string; state: string }) => [a.id, a.state])))
    .catch(() => undefined);
  const held = new Set(copies.map((c) => c.meta.attachmentId));
  const runs: Promise<unknown>[] = copies.map(async ({ copy, meta }) => {
    const m = meta as SentMeta & { redriven?: boolean };
    uploading(1);
    try {
      if (m.redriven) return void (await failRow(api, files.sessionId, m, 'the upload was cut short twice'));
      await writeFile(path.join(path.dirname(copy), 'meta.json'), JSON.stringify({ ...m, redriven: true }));
      const o = await uploadToStore(api, files.sessionId, m, copy);
      if (!o.ok) log.warn(`send_file: ${m.attachmentId} not stored on re-drive: ${o.reason}`);
    } finally {
      await dropCopy(copy);
      uploading(-1);
    }
  });
  // The rows list is needed to tell a gone copy's row from a stored one; unread, nothing is failed.
  const gone = rows
    ? files.recent().filter((s) => !s.data.attachment.external && !held.has(s.data.attachment.id) && ['uploading', undefined].includes(rows.get(s.data.attachment.id)))
    : [];
  for (const s of gone) {
    const a = s.data.attachment;
    runs.push(failRow(api, files.sessionId, { attachmentId: a.id, eventId: s.eventId, turnId: s.turnId, name: a.name, mimetype: a.mimetype, bytes: a.bytes ?? 0 }, 'the copy of the file to upload is gone'));
  }
  await Promise.all(runs);
}
