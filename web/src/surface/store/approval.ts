import type { Ask } from '@opencomputer/sdk/computer'

// An approval in one line, read from its payload (`approval.input` is the
// tool's own input, Claude Code's or Codex's): what home, the list and the
// box's next step call it. ui/ApprovalDetail shows the rest.

export type Input = Record<string, unknown>

export const str = (v: unknown) => (typeof v === 'string' ? v : null)

/** `mcp__server__tool` as its server and tool. */
export function mcpName(name: string) {
  const m = name.match(/^mcp__(.+?)__(.+)$/)
  return m ? { server: m[1], tool: m[2] } : null
}

export const basename = (p: string) => p.split('/').filter(Boolean).pop() ?? p

// Lines that set up a script rather than say what it runs.
const SETUP =
  /^(#|set\s|export\s|for\s|while\s|if\s|do$|then$|done|fi$|else$|\}|\{$|[A-Z_][A-Z0-9_]*=\S*$)/

/** The command's program, and its subcommand when it reads as one: "git push", "psql". */
function program(command: string) {
  const line = command
    .split('\n')
    .map((l) =>
      l
        .trim()
        .replace(/^(cd\s+\S+\s*(&&|;)\s*)+/, '')
        .replace(/^((sudo|env|time|nohup|exec)\s+)+/, '')
        .replace(/^([A-Z_][A-Z0-9_]*=\S+\s+)+/, ''),
    )
    .find((l) => l && !SETUP.test(l))
  if (!line) return null
  const [cmd, sub] = line.split(/\s+/)
  const name = basename(cmd)
  return sub && /^[a-z][a-z0-9:-]*$/.test(sub) ? `${name} ${sub}` : name
}

export const toolOf = (ask: Ask) => str(ask.approval?.toolName) ?? ''
export const inputOf = (ask: Ask) => (ask.approval?.input ?? {}) as Input

/**
 * The approval in one line: the agent's own description of a command when it
 * gave one, else what the call does ("Run git push", "Edit Billing.tsx"), else
 * its title without the "Claude wants to" preamble.
 */
export function headline(ask: Ask): string {
  const a = ask.approval
  if (!a) return 'Needs your OK'
  const input = inputOf(ask)
  const title = str(a.title)?.trim() ?? ''
  const plain = title.replace(/^Claude wants to\s+/i, '')
  const own = title && plain === title ? title : null
  const tool = toolOf(ask)
  switch (tool) {
    case 'Bash': {
      const desc = str(input.description) ?? own
      if (desc) return desc
      const prog = program(str(input.command) ?? str(a.command) ?? '')
      return prog ? `Run ${prog}` : 'Run a command'
    }
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const p = str(input.file_path) ?? str(input.notebook_path)
      return p ? `Edit ${basename(p)}` : 'Edit a file'
    }
    case 'Write': {
      const p = str(input.file_path)
      return p ? `Write ${basename(p)}` : 'Write a file'
    }
    case 'ExitPlanMode':
      return 'Review the plan'
  }
  if (own) return own
  if (plain && !/^use\s/i.test(plain))
    return plain[0].toUpperCase() + plain.slice(1)
  const mcp = mcpName(tool)
  if (mcp) {
    const words = mcp.tool.replace(/_/g, ' ')
    return `${words[0].toUpperCase()}${words.slice(1)} · ${mcp.server}`
  }
  return tool ? `Use ${tool}` : 'Needs your OK'
}
