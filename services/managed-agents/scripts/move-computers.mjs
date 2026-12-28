// Design 029, "Moving existing session objects beside the hosts": move the Computer object of every
// organization listed in a file (one id a line) under the rule's name, `machine:<organization id>`.
// An organization is moved only while no turn runs and its machine is not between states: a refusal
// is not a failure, the organization is listed at the end and the same command is run again later.
// Run again, it skips what is moved. It stops at the first answer it does not understand.
//
//   BLUE_SESSION_INDEX_ADMIN_SECRET=… node scripts/move-computers.mjs <org-ids.txt> [--batch] [--empty] [--dry]
//
//   (no flag)  moves; refuses a file of more than one organization
//   --batch    moves every organization in the file
//   --empty    instead of moving: deletes the rows of each frozen old object whose freeze is a week old
//   --dry      reads each organization's status and says what it would do; writes nothing, makes no object
//
// Which organizations have an object at all: `GET /internal/computer/move?account_id=…&id=1` answers the
// two objects' ids without touching them; compare with the namespace's object listing (Cloudflare API).
import { readFile } from "node:fs/promises";

const endpoint = process.env.MANAGED_AGENTS_API_URL ?? "https://managedagents.opencomputer.dev";
const secret = process.env.BLUE_SESSION_INDEX_ADMIN_SECRET;
const flags = new Set(process.argv.slice(2).filter((value) => value.startsWith("--")));
const input = process.argv.slice(2).find((value) => !value.startsWith("--"));

if (!secret) throw new Error("BLUE_SESSION_INDEX_ADMIN_SECRET is required");
if (!input) throw new Error("usage: node scripts/move-computers.mjs <org-ids.txt> [--batch] [--empty] [--dry]");

const accountIds = [...new Set((await readFile(input, "utf8")).split(/\r?\n/).map((value) => value.trim()).filter(Boolean))];
for (const [position, accountId] of accountIds.entries()) {
  if (accountId.startsWith("computer-") || /^pool-[a-z0-9]{6,40}$/.test(accountId) || !/^[A-Za-z0-9_-]+$/.test(accountId)) throw new Error(`invalid account ID at line ${position + 1}`);
}
if (accountIds.length > 1 && !flags.has("--batch") && !flags.has("--dry")) {
  throw new Error(`${accountIds.length} organizations: pass --batch to move or empty more than one`);
}

async function ask(method, accountId, query = {}) {
  const url = new URL("/internal/computer/move", endpoint);
  url.searchParams.set("account_id", accountId);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const response = await fetch(url, { method, headers: { authorization: `Bearer ${secret}` } });
  const body = await response.json().catch(() => null);
  if (!body || (response.status !== 200 && response.status !== 409)) throw new Error(`${method} for ${accountId} answered ${response.status}`);
  return { refused: response.status === 409 ? String(body.error) : null, old: body.old, new: body.new };
}

const live = (status) => status.new !== "absent" && !!status.new.arrival && !status.new.movedTo && !status.new.arrivingFrom;
const counts = { moved: 0, already: 0, later: 0, emptied: 0 };
const later = [];

for (const [position, accountId] of accountIds.entries()) {
  const say = (text) => console.log(`${position + 1}/${accountIds.length} ${accountId}: ${text}`);
  const before = await ask("GET", accountId);

  if (flags.has("--empty")) {
    if (!live(before) || !before.old.movedTo) say("not moved, nothing to empty");
    else if (before.old.emptiedAt) say("already emptied");
    else if (flags.has("--dry")) say(`would empty ${before.old.storedBytes} bytes if its freeze is a week old`);
    else {
      const answer = await ask("POST", accountId, { empty: "1" });
      if (answer.refused) later.push(accountId), counts.later++, say(answer.refused);
      else counts.emptied++, say(`emptied, ${before.old.storedBytes} to ${answer.old.storedBytes} stored bytes`);
    }
    continue;
  }

  if (live(before) || before.new.settled) {
    if (before.old.movedTo !== `machine:${accountId}`) throw new Error(`${accountId}: old name still active`);
    counts.already++;
    say(before.new.settled ? "already under the new name" : "already moved");
    continue;
  }
  if (flags.has("--dry")) {
    say(`would move ${before.old.storedBytes} stored bytes${before.new === "absent" ? "" : ` (new object: ${JSON.stringify(before.new)})`}`);
    continue;
  }
  const answer = await ask("POST", accountId);
  if (answer.refused) {
    later.push(accountId);
    counts.later++;
    say(answer.refused);
    continue;
  }
  // The answer is read back, not trusted: the old object frozen towards the new one, the new one live.
  if ((!live(answer) && !answer.new.settled) || answer.old.movedTo !== `machine:${accountId}`) throw new Error(`${accountId}: moved, but its status does not say so: ${JSON.stringify(answer)}`);
  if (answer.new.settled) {
    counts.already++;
    say("already under the new name");
    continue;
  }
  counts.moved++;
  say(`moved in ${answer.new.arrival.ms} ms, ${answer.new.arrival.rows} rows, ${answer.new.storedBytes} stored bytes`);
}

console.log(JSON.stringify(counts));
if (later.length) console.log(`run again later for:\n${later.join("\n")}`);
