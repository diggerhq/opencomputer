// What a thread's summary may hold (`page.set`): a small subset of markdown, short enough to read at a glance.
//
// The subset: paragraphs, `- ` bullets, `### ` labels over bullets, and in the text bold, code and links. It opens
// with a paragraph, which says where the thread stands and is all that shows when there is little room. The
// app lays the rest out (web/src/surface/ui/summary.ts reads the same subset). What is counted is what is read: a
// link counts as its words. A refusal says what is wrong and by how much, for the agent to write it again.

import { REPLIES_MAX, SUMMARY_MAX } from "./table.js";

/** A line as it is read: without its marker, its links' targets and its marks. */
const shown = (line: string): string =>
  line
    .replace(/^\s*(?:[-*]|#{1,6})\s+/, "")
    .replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/\*\*|`/g, "");
/** Characters as a person counts them, so that an emoji is not two. */
const count = (text: string): number => [...text].length;

/** What is not in the subset, and what to do instead. Looked for outside code spans. */
const NOT: [RegExp, string][] = [
  [/^\s*(?:```|~~~)/m, "It has a code block; put a short name in `code`, and leave the rest in the conversation."],
  [/^\s*\|.*\|\s*$/m, "It has a table; write each row as `- **Name** text`, which is laid out in columns."],
  [/!\[[^\]]*\]\(/, "It has an image; leave it in the conversation."],
  [/<\/?[a-z][^>]*>/i, "It has HTML; use the markdown the tool describes."],
  [/^[ \t]+[-*]\s+/m, "It has a bullet inside a bullet; keep bullets to one level."],
  [/^\s*\d+[.)]\s+/m, "It has a numbered list; use `- ` bullets."],
];

/** Why `text` cannot be a summary, in a sentence; null when it can. */
export function summaryProblem(text: string): string | null {
  const lines = text.trim().split(/\r?\n/);
  const bare = lines.map((l) => (/^\s*(?:```|~~~)/.test(l) ? l : l.replace(/`[^`]*`/g, "x"))).join("\n");
  for (const [found, why] of NOT) if (found.test(bare)) return why;

  const bullets = lines.filter((l) => /^[-*]\s+/.test(l)).length;
  const labels = lines.filter((l) => /^#{1,6}\s+/.test(l)).length;
  if (/^(?:[-*]|#{1,6})\s+/.test(lines[0] ?? "")) return "Open it with a line or two on where the thread stands, before any bullet or label.";
  const end = lines.findIndex((l) => l.trim() === "" || /^(?:[-*]|#{1,6})\s+/.test(l));
  const first = count(shown(lines.slice(0, end < 0 ? undefined : end).join(" ")));
  if (first > SUMMARY_MAX.first) return `Its first paragraph is ${first} characters; at most ${SUMMARY_MAX.first}, as it may be all that shows.`;
  const all = count(lines.map(shown).filter(Boolean).join(" "));
  if (all > SUMMARY_MAX.characters) return `It is ${all} characters; at most ${SUMMARY_MAX.characters}. Keep what they need to pick the thread up again.`;
  if (bullets > SUMMARY_MAX.bullets) return `It has ${bullets} bullets; at most ${SUMMARY_MAX.bullets}.`;
  if (labels > SUMMARY_MAX.labels) return `It has ${labels} labels; at most ${SUMMARY_MAX.labels}.`;
  return null;
}

/** Why `replies` cannot be a thread's suggested replies; null when they can. */
export function repliesProblem(replies: readonly string[]): string | null {
  if (replies.length > REPLIES_MAX.count) return `There are ${replies.length} replies; at most ${REPLIES_MAX.count}.`;
  const long = replies.find((r) => count(r) > REPLIES_MAX.characters);
  return long === undefined ? null : `The reply "${long.slice(0, 60)}" is ${count(long)} characters; at most ${REPLIES_MAX.characters}.`;
}
