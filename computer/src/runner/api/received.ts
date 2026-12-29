// What a `message.received` records beside the message's text: where it came
// from, whom it speaks to and what it did to the asks open when it came.

import type { EventDataOf } from '../../api/schema-events.js';
import { addresses, type Mentioned } from '../names.js';
import type { SentFrom } from './tap.js';

type Received = EventDataOf<'message.received'>;

/** The asks a message sent while they were open closes: those it declines, or the one whose last question it answers. */
export type Closes = Pick<Received, 'declinedAskIds' | 'answeredAskId'>;

/**
 * Where a message came from (design 022 7.1): its files and the surface it was typed on, as the `api` frame carried it.
 * Its files are the session's own uploads, then people's Slack files with `external` (design 022 5.3).
 */
export const messageOrigin = (from?: Pick<SentFrom, 'attachments' | 'surfaceId' | 'personFiles'>): Pick<Received, 'attachments' | 'surfaceId'> => ({
  attachments: [...(from?.attachments ?? []).map((a) => ({ ...a, external: null })), ...(from?.personFiles ?? []).map((p) => p.ref)],
  surfaceId: from?.surfaceId ?? null,
});

/** `addressed`, written only of a message that does not speak to the agent. */
export const aside = (mentioned?: Mentioned): Pick<Received, 'addressed' | 'inlineMention'> => (addresses(mentioned) ? {} : { addressed: false, ...(mentioned === 'inline' ? { inlineMention: true } : {}) });
