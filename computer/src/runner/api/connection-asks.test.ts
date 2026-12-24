// request_connection off Slack (work 080): an ask the app draws as a Connect card.
import { describe, expect, it } from 'vitest';
import { Asks } from './asks.js';
import type { Ask } from '../../api/schema-objects.js';

describe('connection asks', () => {
  const setup = () => {
    const events: Ask[] = [];
    const asks = new Asks({
      sessionId: 'cs_test', turnId: () => 'tn_test',
      record: (_type, ask) => events.push(structuredClone(ask)),
      actorOf: (id) => ({ id, name: id, via: 'api', client: null }),
      changed: () => {},
    });
    return { events, asks };
  };
  const actor = { id: 'usr_owner', name: 'Owner', via: 'dashboard' as const, client: null };

  it('stays open until its service is granted and the next message reaches the agent', () => {
    const { events, asks } = setup();
    const handle = asks.open({ kind: 'connection', connection: { service: 'gmail', reason: 'Read the inbox' } }, () => {});
    expect(events[0]).toMatchObject({ kind: 'connection', status: 'open', connection: { service: 'gmail', reason: 'Read the inbox' }, secret: null });
    asks.connectionGranted('linear');
    asks.closeReadySecrets(actor);
    expect(asks.openIds()).toEqual([handle.id]);
    asks.connectionGranted('gmail');
    expect(asks.openIds()).toEqual([handle.id]);
    asks.closeReadySecrets(actor);
    expect(asks.openIds()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ status: 'answered', answer: null, closedBy: { id: 'usr_owner' } });
  });

  it('is granted, not answered, over the API', () => {
    const { asks } = setup();
    const handle = asks.open({ kind: 'connection', connection: { service: 'gmail', reason: '' } }, () => {});
    const r = asks.answer(handle.id, { decision: 'allow' }, actor);
    expect(r).toMatchObject({ error: { code: 'answer_with_connection' } });
  });

  it('other asks carry no connection field', () => {
    const { events, asks } = setup();
    asks.open({ kind: 'secret', secret: { name: 'T', purpose: '', file: false } }, () => {});
    expect('connection' in events[0]!).toBe(false);
  });
});
