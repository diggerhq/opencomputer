// The memory section of a fork's AGENTS.md (work 170, the Agent Memory Repo
// format, https://cognition.com/agent-memory-repo): which directory holds the
// organization's memory and how to read and write it. Pure.
//
// Invariants: present only when the definition has a `role: "memory"`
// repository (definition.ts allows at most one) and it is checked out; it
// comes from the release, never from the repository, so a session cannot
// rewrite what the next one is told. The memory itself is not inlined: the
// host reads no file a session can write (sandbox/workspace.ts), so the agent
// reads MEMORY.md itself, first.

import { isMemory, type RepoDef } from './definition.js';

export const MEMORY_HEADING = '## Memory';

/** Markdown for the section, or undefined when there is no memory repository checked out. */
export function memorySection(repos: RepoDef[], checkedOut: Set<string>): string | undefined {
  const repo = repos.find((r) => isMemory(r) && !r.unpublished);
  if (!repo || !checkedOut.has(repo.name)) return undefined;
  const dir = `\`${repo.name}\``;
  const main = repo.branch ?? 'main';
  const lines = [
    MEMORY_HEADING,
    '',
    `${dir} is this organization's memory: what earlier sessions learned that helps the next one. Every session of the ` +
      'organization shares it, and a nightly job merges duplicates and prunes what is outdated.',
    '',
    `- **Read \`${repo.name}/MEMORY.md\` before your first reply.** It is the index; follow its \`[[path]]\` links, or ` +
      `search ${dir}, when a task touches what an entry names.`,
    '- Add what a teammate\'s session would want to know next time: how a repository or service really works, ' +
      'commands and queries that worked, decisions and why, customers, naming quirks, mistakes not to repeat. When ' +
      'someone says "remember …", add it. Facts about one person (their preferences, role, projects) go in ' +
      '`people/<name>.md`. Everyone in the organization reads all of it: never secrets, tokens or anything private.',
    '- An entry is one line in `MEMORY.md`: `- <fact> [source: <$SP_SESSION_ID, or who said it>; added: YYYY-MM-DD]`. ' +
      'Longer notes go in their own file, linked from the entry as `[[path/to/file.md]]`. Fix or remove an entry you ' +
      'find wrong rather than adding a contradicting one.',
    `- Like the knowledge repository, it takes no pull requests: \`git pull --rebase origin ${main}\`, edit, commit, ` +
      `\`git push origin HEAD:${main}\` after every change; when the push is refused, pull with rebase and push again.`,
  ];
  return `${lines.join('\n')}\n`;
}
