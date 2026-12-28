// A Slack turn's runner events carry `surface` and `path` (slack-trace.ts). The
// turn row's `surface` and `path` come from `turn.started`, and Grafana's k2/k3
// alert rules and the Slack dashboards filter on them: from 2026-11-26 (work 118)
// to this test they were empty on every runner event, so those rules could not fire.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Batch, createTelemetry } from '../telemetry/emitter.js';
import { SlackTraces } from './slack-trace.js';
import { TurnEvents } from './turn-events.js';

const AT = { teamId: 'T1', channel: 'C1' };

describe('a Slack turn’s trace', () => {
  it('takes its cold path once after the runner took the session, then is warm', () => {
    const paths = (how: { spare: boolean; resumes: boolean }) => {
      const s = new SlackTraces();
      s.bound(how);
      return [s.next({ userId: 'U1', ts: '1.1' }, AT).path, s.next({ userId: 'U1', ts: '1.2' }, AT).path];
    };
    expect(paths({ spare: false, resumes: false })).toEqual(['new', 'warm']);
    expect(paths({ spare: false, resumes: true })).toEqual(['resume', 'warm']);
    expect(paths({ spare: true, resumes: false })).toEqual(['prewarmed', 'warm']);
    expect(new SlackTraces().next({ userId: 'U1', ts: '1.1' }, AT).path).toBe('warm');
  });

  it('is sent from the Slack message, not from when the runner read it', () => {
    const t = new SlackTraces().next({ userId: 'U9', ts: '1766880000.000200' }, AT, 1766880003000);
    expect(t).toMatchObject({ sentAt: 1766880000000, receivedAt: 1766880003000, surface: 'slack', surfaceWorkspaceId: 'T1', conversationId: 'C1', personId: 'U9' });
    expect(new SlackTraces().next({ userId: 'U9', ts: 'x' }, AT, 5).sentAt).toBe(5);
    expect(new SlackTraces().next({ userId: 'U9' }, AT, 7).sentAt).toBe(7); // a typed message
  });

  it('puts surface and path on the turn’s runner events', async () => {
    const batches: Batch[] = [];
    const telemetry = createTelemetry({ service: 'runner', version: 'test', region: 'local', send: (b) => void batches.push(b) });
    const turns = new TurnEvents(telemetry, { model: () => undefined, tierOf: () => undefined, provider: () => undefined });
    const slack = new SlackTraces();
    slack.bound({ spare: false, resumes: true });
    turns.delivered(slack.next({ userId: 'U1', ts: '1766880000.000100' }, AT), 'tn_000000000001');
    turns.pushed(false, 'person', 'tn_000000000001');
    await telemetry.flush();
    const events = batches.flatMap((b) => b.events);
    for (const name of ['delivery.received', 'prompt.pushed', 'turn.started'])
      expect(events.find((e) => e.event_name === name), name).toMatchObject({ surface: 'slack', surface_workspace_id: 'T1', conversation_id: 'C1', person_id: 'U1', path: 'resume' });
  });

  // runner/main.ts runs on import, so it is read rather than run: its Slack turns must hand TurnEvents this trace.
  it('is what the runner hands TurnEvents for a Slack message', () => {
    const main = readFileSync(join(import.meta.dirname, 'main.ts'), 'utf8');
    const take = main.slice(main.indexOf('take(turnId, who) {'), main.indexOf('take(turnId, who) {') + 500);
    expect(take).toMatch(/turns\.delivered\(at && slackTraces\.next\(who, \{ teamId: at\.team, channel: at\.channel \}\), turnId\)/);
    const bind = main.slice(main.indexOf('function bind('), main.indexOf('function bind(') + 200);
    expect(bind).toMatch(/slackTraces\.bound\(/);
  });
});
