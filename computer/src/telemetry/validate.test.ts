import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, tbTime, uuidv7 } from './envelope.js';
import { checkEvent, refusal } from './validate.js';

const at = tbTime(Date.UTC(2026, 9, 12, 10, 0, 0, 123));
const event = (over: Record<string, unknown> = {}) => ({
  schema_version: SCHEMA_VERSION,
  event_id: uuidv7(),
  event_name: 'fork.repo',
  occurred_at: at,
  service_name: 'host',
  service_version: 'abc123',
  region: 'westus2',
  synthetic: false,
  data: { repo: 'opencomputer', fetch_ms: 120 },
  ...over,
});

describe('checkEvent', () => {
  it.each([
    ['an unknown field', { prompt: 'hi' }],
    ['a non-scalar data value', { data: { repo: ['a'] } }],
    ['a value outside a closed list', { error_type: 'segfault' }],
    ['an outcome outside the closed list', { outcome: 'exploded' }],
    ['a free-form error code', { error_code: 'Error: ENOENT, open /etc/passwd' }],
    ['an oversized field', { tool_name: 'x'.repeat(257) }],
    ['a Slack token', { data: { repo: 'xoxb-1234-5678' } }],
    ['an API key', { error_code: 'sk-ant-api03-abcdefgh' }],
    ['a GitHub token', { conversation_id: 'ghs_abcdefghijklmnopqrstuvwx' }],
    ['an OpenComputer API key', { conversation_id: 'osb_abcdefghijklmnopqrstuvwx' }],
    ['an Authorization header', { data: { repo: 'Bearer abc' } }],
    ['a filesystem path', { data: { repo: '/data/people/owner/ws/secret' } }],
    ['a URL', { surface_workspace_id: 'https://github.com/acme/api' }],
    ['multi-line text', { data: { repo: 'line one\nline two' } }],
    ['a bad timestamp', { occurred_at: '2026-10-12T10:00:00Z' }],
    ['a missing required field', { region: undefined }],
    ['a wrong schema version', { schema_version: 2 }],
    ['an infinite duration', { duration_ms: Number.POSITIVE_INFINITY }],
  ])('drops %s', (_, over) => {
    expect(checkEvent(event(over)).ok).toBe(false);
  });
});

describe('refusal', () => {
  it('names a record by its event (a turn row as turn) and the field before the reason; anything else is unknown', () => {
    expect(refusal({ event_name: 'runner.launched' }, 'data.image: contains /')).toEqual({ event: 'runner.launched', field: 'data.image' });
    expect(refusal({ turn_id: 'tn_1' }, 'outcome: not one of')).toEqual({ event: 'turn', field: 'outcome' });
    expect(refusal({ event_name: 'Has Spaces/x' }, 'not a record')).toEqual({ event: 'unknown', field: 'unknown' });
    expect(refusal('nope', 'x')).toEqual({ event: 'unknown', field: 'unknown' });
    expect(refusal({ event_name: 'made.up' }, 'data.image: contains /')).toEqual({ event: 'unknown', field: 'data.unknown' });
    expect(refusal({ event_name: 'runner.launched' }, 'data.made_up: contains /')).toEqual({ event: 'runner.launched', field: 'data.unknown' });
    expect(refusal({ event_name: 'runner.launched' }, 'made_up: unknown field')).toEqual({ event: 'runner.launched', field: 'unknown' });
  });
});
