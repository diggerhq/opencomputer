// Calvin's tools (../../tools.ts) as the in-process `calvin` MCP server
// Claude Code is started with.

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { CalvinTools } from '../types.js';
import type { CalvinTool } from '../../tool.js';
import { calvinTools } from '../../tools.js';

/** `limit`: what becomes of each tool, its name, description and input as they are (a fork's, ../../doc-turn.ts). */
export function calvinServer({ cwd, hooks, sendFile, postCard }: CalvinTools, limit = (t: CalvinTool) => t) {
  return createSdkMcpServer({
    name: 'calvin',
    tools: calvinTools(cwd, hooks, sendFile, postCard).map(limit).map((t) =>
      tool(t.name, t.description, t.inputSchema, async (args, extra) => ({ ...(await t.handler(args, toolCall(extra))) }), t.alwaysLoad ? { alwaysLoad: true } : undefined),
    ),
  });
}

/** The tool call's id, which Claude Code sends in the request's `_meta`. */
function toolCall(extra: unknown) {
  const id = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.['claudecode/toolUseId'];
  return typeof id === 'string' ? { id } : undefined;
}
