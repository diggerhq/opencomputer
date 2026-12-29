// request_connection (serverless-agents-ws work 080): the computer uses only
// connections people grant it. When a call answers connection_not_found, the
// agent asks here; in Slack the gateway posts a "Grant …" button in the thread,
// and whoever clicks it grants one of their own connections in a private form.
// In the app, the ask is drawn as a Connect card in the thread. A connector the
// organization added (design 032) is asked for the same way, by its id or name.
// The host stamps the session, so a thread asks only for itself.

import { tool } from './tool.js';
import { z } from 'zod';
import { plainName } from '../../contracts/plain-name.js';
import type { ConnectionRequest } from '../protocol.js';
import { askOwner } from './ask-owner.js';
import { errorText } from '../log.js';
import { V1_PREFIX } from './cloud.js';
import { CONNECTION_SERVICES } from './services.js';
import type { Work } from './work.js';

interface Connector {
  id: string;
  name: string;
}

/** The connectors the organization added (design 032), as `GET /v1/connectors` pages them. */
async function connectorsOf(w: Work | undefined, timeout?: number): Promise<Connector[]> {
  const all: Connector[] = [];
  let cursor: string | undefined;
  if (w)
    do {
      const page = await w.api.call('GET', '/connectors', { prefix: V1_PREFIX, query: { limit: 200, cursor }, timeout });
      all.push(...page.connectors);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  return all;
}

/** The built-in service of that name, however it is capitalized. */
const serviceOf = (wanted: string) => CONNECTION_SERVICES.find((s) => s === wanted.toLowerCase());

/** Names are people's words: flattened and quoted, so none reads as ours. */
const quoted = (c: Connector) => `"${plainName(c.name) || 'connector'}"`;
const listed = (of: Connector[]) => of.slice(0, 50).map((c) => `${quoted(c)} (${c.id})`).join(', ');
/** Those of that name, also as the agent was shown it. */
const named = (of: Connector[], wanted: string) => of.filter((c) => plainName(c.name).toLowerCase() === plainName(wanted).toLowerCase());

/** What a published bot also asks its owner for: a repository to read, or to write to. Every other session reaches what its person does. */
const GITHUB = 'github';
const NO_GRANT = "this session needs no grant for GitHub: it reaches the repositories the organization's GitHub App does";

/** For the agent that meant the connector: a built-in's name is never read as a connector's. "" when none has it, or the list does not come. */
async function namesakes(w: Work | undefined, builtIn: string): Promise<string> {
  const same = named(await connectorsOf(w, 5000).catch(() => []), builtIn);
  return same.length ? `, not for the organization's connector ${listed(same)}: to ask for that, pass its id` : '';
}

/** What to ask for: a built-in service, or the one connector with that id or name. Throws with what there is to choose from. */
async function resolve(w: Work | undefined, wanted: string): Promise<{ service: string; name: string }> {
  const service = serviceOf(wanted);
  if (service) return { service, name: `the built-in service ${service}${await namesakes(w, service)}` };
  const connectors = await connectorsOf(w);
  const byId = connectors.filter((c) => c.id === wanted);
  const found = byId.length ? byId : named(connectors, wanted);
  if (found.length === 1) return { service: found[0]!.id, name: `the connector ${quoted(found[0]!)}` };
  if (found.length) throw new Error(`several connectors have that name; pass the id of one: ${listed(found)}`);
  throw new Error(
    (wanted.toLowerCase() === GITHUB ? `${NO_GRANT}. No connector has that name. ` : 'there is no such service or connector. ') +
      `Services: ${CONNECTION_SERVICES.join(', ')}. ` +
      (connectors.length ? `Connectors: ${listed(connectors)}.` : 'The organization has added no connectors; a person adds one on the Connections page.'),
  );
}

export function requestConnectionTool(ask: (req: ConnectionRequest) => Promise<void>, w?: Work) {
  const asked = new Set<string>();
  const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
  return tool(
    'request_connection',
    'Ask the person in this thread to grant you a connection to a service (Linear, Gmail, Google Calendar, ' +
      'Drive or Sheets) when a call through it answers connection_not_found, or to a connector the organization added ' +
      'when you need its tools and do not have them. This posts a button (in Slack) or a Connect card ' +
      '(in the app); they pick one of their own connections, for this thread or all their threads. Never ask for their tokens instead. ' +
      'In a published bot this asks the bot\'s owner instead, also for a GitHub repository it cannot read or push to (service github, with repository). After calling this, end your turn and wait: you get a message when it is granted. `opencomputer connection grants` ' +
      'shows what is granted.',
    {
      service: z.string().trim().min(1).max(200).describe(`The service to connect (${CONNECTION_SERVICES.join(', ')}), or a connector's name or id (cn_...); github only in a published bot, for a repository`),
      repository: z.string().max(200).optional().describe('With github: the repository to read, as owner/name'),
      write: z.boolean().optional().describe('With repository: also to push to it, and to open and merge pull requests there. Ask for this only when the work needs it'),
      reason: z.string().min(3).max(200).describe('One line: what you need it for, shown to the person'),
    },
    async ({ service: wanted, repository, write, reason: said }, call) => {
      const reason = said.replace(/\s+/g, ' ').trim();
      // Without a repository, `github` may be a connector of that name.
      const github = wanted.toLowerCase() === GITHUB && repository;
      const owner = w && (await askOwner(w, github ? { kind: 'repository', id: github, ...(write ? { rights: 'write' as const } : {}), reason } : { kind: 'connection', id: serviceOf(wanted) ?? wanted, reason }, call));
      if (owner) return owner;
      if (github) return fail(NO_GRANT);
      let what: { service: string; name: string };
      try {
        what = await resolve(w, wanted);
      } catch (e) {
        return fail(`could not ask: ${errorText(e)}`);
      }
      const { service, name } = what;
      if (asked.has(service)) return fail(`already asked in this session for ${name}. Ask the person in chat whether they saw the button or card`);
      try {
        await ask({ service, reason });
        asked.add(service);
        return { content: [{ type: 'text' as const, text: `Asked in the thread for ${name}. End your turn now; you get a message when it is granted.` }] };
      } catch (e) {
        return fail(`could not ask: ${errorText(e)}`);
      }
    },
    { alwaysLoad: true },
  );
}
