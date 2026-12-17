// `ask` and `withdraw` (design 025 section 8.10): how a work's or an area's
// session puts something to the person. An ask is a row in Org; it does not
// hold the turn open, and it waits until it is answered. There are two kinds:
// `choose` (2 to 4 options, one recommended; approving is a `choose` with two
// options the agent labels) and `provide` (the agent needs something from the
// person). A secret is never asked for here: request_secret keeps the value
// out of the conversation.
//
// Invariants: an ask says what it blocks (`why`), and a `choose` carries a
// recommendation, or it is refused before Org is called; the result tells the
// model what to do next, because nothing else does; a helper does not ask.

import { z } from 'zod';
import { ASKID, asPart, type Parts } from './part.js';
import { tool, type CalvinTool } from './tool.js';
import { keyOf, workId } from './work.js';

const APPLY = ['work.end', 'work.move', 'area.create', 'notes.save', 'work.start'] as const;

const option = z
  .object({
    id: z.string().min(1).max(40).describe('A short id of your choosing, unique among the options'),
    label: z.string().min(1).max(80).describe('The option as the person reads it'),
    detail: z.string().max(300).optional(),
    apply: z
      .object({ name: z.enum(APPLY), args: z.record(z.string(), z.unknown()) })
      .strict()
      .optional()
      .describe('A change the platform makes when this option is taken: its name and arguments. Leave out the ids of rows it would create'),
  })
  .strict();

export function askTools(p: Parts): CalvinTool[] {
  const tools = [
    tool(
      'ask',
      'Put something to the person that only they can settle. `choose`: 2 to 4 options and `recommend`, the id of the one you would take; to have something approved, give two options you label. ' +
        '`provide`: you need something from them (text or a file); never a secret, which is request_secret. `line` is the question as they read it in a list; `why` is what it blocks. ' +
        'It does not wait: the answer comes later as a message.',
      {
        kind: z.enum(['choose', 'provide']),
        line: z.string().min(1).max(200).describe('The question, in one line'),
        why: z.string().min(1).max(300).describe('What this blocks'),
        options: z.array(option).optional().describe('choose: 2 to 4 options'),
        recommend: z.string().optional().describe('choose: the id of the option you recommend'),
        accepts: z.enum(['text', 'file']).optional().describe('provide: what you need'),
      },
      ({ kind, line, why, options, recommend, accepts }, call) =>
        asPart(p, 'ask', ['area', 'work'], 'not asked', async (spec) => {
          if (kind === 'choose') {
            if (!options || options.length < 2 || options.length > 4) throw new Error('a choose ask takes 2 to 4 options');
            if (new Set(options.map((o) => o.id)).size !== options.length) throw new Error('two options have the same id');
            if (!recommend) throw new Error('a choose ask needs `recommend`: the id of the option you would take');
            if (!options.some((o) => o.id === recommend)) throw new Error(`\`recommend\` names no option; the ids are ${options.map((o) => o.id).join(', ')}`);
            if (accepts) throw new Error('`accepts` is for a provide ask');
          } else if (options?.length || recommend) throw new Error('a provide ask takes no options and no recommendation; to offer choices, use kind choose');
          const id = workId('ask');
          const r = await p.org.ask(id, { kind, line, why, ...(kind === 'choose' ? { options, recommend } : { accepts: accepts ?? 'text' }) }, keyOf(call));
          const open = typeof r.open === 'number' ? ` ${r.open} ${r.open === 1 ? 'ask is' : 'asks are'} open for ${r.person ?? p.person.name ?? 'the person'} across their work.` : '';
          return [
            `Asked (${id}).${open}`,
            'This does not wait for them. Go on only with what does not depend on the answer.',
            spec.part === 'work' ? `Then report with wait: { line, on: { ask: "${id}" } } and end your turn.` : 'Then end your turn.',
            'The answer comes to you as a message. The ask waits until the person answers.',
          ].join('\n');
        }),
      { alwaysLoad: true },
    ),
    tool(
      'withdraw',
      'Withdraw an ask you raised that no longer needs an answer, with the reason. The person still sees it, withdrawn, with your reason.',
      { ask: z.string().regex(ASKID).describe('The ask (ask_…)'), why: z.string().min(1).max(300).describe('Why it no longer needs them') },
      ({ ask, why }, call) =>
        asPart(p, 'withdraw', ['area', 'work'], 'not withdrawn', async () => {
          await p.org.withdraw(ask, { why }, keyOf(call));
          return 'Withdrawn. It stays listed for the person for seven days with your reason.';
        }),
      { alwaysLoad: true },
    ),
  ];
  return tools as CalvinTool[];
}
