// The re-drive on start (design 022 5.1): a runner that stopped mid-upload
// (a suspend, a crash, an idle exit) finishes its shared files' store uploads
// when it starts again, so the app's placeholder resolves.
//
// Invariants:
// - a copy under `.sent/<id>/` is a file whose store row may not be settled:
//   it is uploaded again (the store's PUT is idempotent by id, so a row that is
//   ready already costs one call), once per start, and at most twice in all;
//   a second re-drive fails the row instead, so a file that cannot land does
//   not keep a machine awake on every start;
// - the copy is dropped only once the row is settled (stored or failed): when
//   even the `fail` call does not land, the next start tries again;
// - a copy another session shared (`meta.sessionId`, a workspace forked with
//   `.sent/` in it) is left alone: its rows and quota are not this session's;
// - a file the log's last turns shared whose copy is gone and whose row is
//   absent or still uploading is failed, so the app says so instead of waiting.
//   Older files have no copy left only if the disk lost it; the store's sweep
//   fails their rows;
// - a file that ends not stored is told to the agent, one line with its next
//   input (`late`);
// - Slack is not re-driven: an upload cut short there cannot be told from one
//   that landed, and a second post would show the file twice.

import { log } from '../log.js';
import type { FileLog } from './api/files.js';
import type { CloudApi } from './cloud.js';
import { dropCopy, listCopies, type SentMeta, writeMeta } from './sent-copy.js';
import { enc, failRow, uploadToStore } from './store-upload.js';

/**
 * Re-drives the store uploads of `cwd`'s copies for `files`'s session; `uploading` counts them for the idle report,
 * `late` tells the agent of a file that ends not stored.
 */
export async function redriveSent(cwd: string, files: FileLog, api: CloudApi, uploading: (d: 1 | -1) => void = () => {}, late: (line: string) => void = () => {}): Promise<void> {
  const copies = (await listCopies(cwd)).filter((c) => !c.meta.sessionId || c.meta.sessionId === files.sessionId);
  const rows = await api
    .call('GET', `/sessions/${enc(files.sessionId)}/attachments`)
    .then((r) => new Map<string, string>((r?.attachments ?? []).map((a: { id: string; state: string }) => [a.id, a.state])))
    .catch(() => undefined);
  const held = new Set(copies.map((c) => c.meta.attachmentId));
  const notStored = (m: SentMeta, reason: string) => {
    log.warn(`send_file: ${m.attachmentId} not stored on re-drive: ${reason}`);
    // A person's Slack file (slack-files.ts) is not one the agent sent: nothing to tell it.
    if (!m.external) late(`send_file: ${m.name}, sent before the runner restarted, could not be stored for the app (${reason}).`);
  };
  const runs: Promise<unknown>[] = copies.map(async ({ copy, meta: m }) => {
    uploading(1);
    let settled = false;
    try {
      if (m.redriven) {
        // Stored after all (the last pass's upload landed after it was cut short): nothing to tell.
        if (['ready', 'attached'].includes(rows?.get(m.attachmentId) ?? '')) return void (settled = true);
        // A person's Slack file whose row was never made gets none (store-upload.ts): its chip stays the link.
        if (m.external && rows && !rows.has(m.attachmentId)) return void (settled = true);
        const reason = 'the upload was cut short twice';
        const f = await failRow(api, files.sessionId, m, reason);
        settled = !!f;
        if (f === 'failed') notStored(m, reason);
        return;
      }
      await writeMeta(copy, { ...m, redriven: true });
      // A row the list holds was made by the pass cut short; an unread list may hold it too: `fail` it if the upload fails.
      const o = await uploadToStore(api, files.sessionId, m, copy, { created: rows ? rows.has(m.attachmentId) : true });
      settled = o.ok || o.rowFailed;
      if (!o.ok && o.rowFailed) notStored(m, o.reason);
    } finally {
      if (settled) await dropCopy(copy);
      uploading(-1);
    }
  });
  // The rows list is needed to tell a gone copy's row from a stored one; unread, nothing is failed.
  const gone = rows
    ? files.recent().filter((s) => !s.data.attachment.external && !held.has(s.data.attachment.id) && ['uploading', undefined].includes(rows.get(s.data.attachment.id)))
    : [];
  for (const s of gone) {
    const a = s.data.attachment;
    const m: SentMeta = { attachmentId: a.id, eventId: s.eventId, turnId: s.turnId, name: a.name, mimetype: a.mimetype, bytes: a.bytes ?? 0 };
    const reason = 'the copy of the file to upload is gone';
    runs.push(failRow(api, files.sessionId, m, reason).then((f) => f === 'failed' && notStored(m, reason)));
  }
  await Promise.all(runs);
}
