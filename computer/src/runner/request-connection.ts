// request_connection (serverless-agents-ws work 080): the computer uses only
// connections people grant it. When a call answers connection_not_found, the
// agent asks here; in Slack the gateway posts a "Grant …" button in the thread,
// and whoever clicks it grants one of their own connections in a private form.
// In the app, the ask is drawn as a Connect card in the thread.
// The host stamps the session, so a thread asks only for itself.

import { tool } from './tool.js';
import { z } from 'zod';
import type { ConnectionRequest } from '../protocol.js';
import { askOwner } from './ask-owner.js';
import { errorText } from '../log.js';
import type { Work } from './work.js';

/** The services the gateway grants (managed-agents computer/connections.ts); GitHub reaches sessions through its own tokens. */
export const CONNECTION_SERVICES = ['linear', 'gmail', 'calendar', 'drive', 'sheets'] as const;

/** What a published bot also asks its owner for: a repository to read. Every other session reaches what its person does. */
const GITHUB = 'github';

export function requestConnectionTool(ask: (req: ConnectionRequest) => Promise<void>, w?: Work) {
  const asked = new Set<string>();
  const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
  return tool(
    'request_connection',
    'Ask the person in this thread to grant you a connection to a service (Linear, Gmail, Google Calendar, ' +
      'Drive or Sheets) when a call through it answers connection_not_found. This posts a button (in Slack) or a Connect card ' +
      '(in the app); they pick one of their own connections, for this thread or all their threads. Never ask for their tokens instead. ' +
      'In a published bot this asks the bot\'s owner instead, also for a GitHub repository it cannot read (service github, with repository). After calling this, end your turn and wait: you get a message when it is granted. `opencomputer connection grants` ' +
      'shows what is granted.',
    {
      service: z.enum([...CONNECTION_SERVICES, GITHUB]).describe('The service to connect; github only in a published bot, for a repository'),
      repository: z.string().max(200).optional().describe('With github: the repository to read, as owner/name'),
      reason: z.string().min(3).max(200).describe('One line: what you need it for, shown to the person'),
    },
    async ({ service, repository, reason: said }, call) => {
      const reason = said.replace(/\s+/g, ' ').trim();
      if (service === GITHUB && !repository) return fail('name the repository, as owner/name');
      const owner = w && (await askOwner(w, service === GITHUB ? { kind: 'repository', id: repository!, reason } : { kind: 'connection', id: service, reason }, call));
      if (owner) return owner;
      if (service === GITHUB) return fail('this session needs no grant for GitHub: it reaches the repositories the organization\'s GitHub App does');
      if (asked.has(service)) return fail(`already asked for ${service} in this session; ask the person in chat whether they saw the button or card`);
      try {
        await ask({ service, reason });
        asked.add(service);
        return { content: [{ type: 'text' as const, text: `Asked for ${service} in the thread. End your turn now; you get a message when it is granted.` }] };
      } catch (e) {
        return fail(`could not ask: ${errorText(e)}`);
      }
    },
    { alwaysLoad: true },
  );
}
