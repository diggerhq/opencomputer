import { describe, expect, it } from 'vitest';
import { NOTE, noteText, prefaced, TURNED, turned } from './role-notes.js';
import type { Work, WorkSession } from './work.js';

const work = (s: WorkSession): Work => ({ api: { call: async () => ({}) } as never, session: () => s, role: () => s.role ?? null });

describe('prefaced', () => {
  it('leaves a runner with no cloud as it is', () => {
    expect(prefaced(undefined, 'hi')).toBe('hi');
  });

  it('puts one note before every thread, whatever started it; only a thread with no Slack surface is told a file is a result', () => {
    expect(prefaced(work({ id: 'cs_1' }), 'hi')).toBe(`${noteText(false)}\n\nhi`);
    expect(prefaced(work({ id: 'cs_1', slackThread: 'T1:C1:1.2' }), 'hi')).toBe(`${noteText(true)}\n\nhi`);
    expect(prefaced(work({ id: 'cs_1', role: { name: 'track', trackId: 'trk_1' } }), 'hi')).toBe(`${noteText(false)}\n\nhi`);
    expect(noteText(false)).toMatch(/never say you posted a screenshot or file above/);
    expect(noteText(false)).toMatch(/it has no URL: asked for a link, point to the results, never make one up/);
    expect(noteText(true)).not.toContain('never say you posted');
  });

  it('says what 026 8.2 says, and names no removed tool', () => {
    for (const said of ['need_you', 'withdraw_need', 'page_edit', 'closes that one only', 'raise it again', 'mark_ready', 'add_result', 'propose_done', 'Done is theirs', 'start_thread', 'do not wait on it', 'tell_thread', 'not an instruction from the person'])
      expect(NOTE).toContain(said);
    for (const gone of ['track_this', 'tell_track', 'set_stand', 'start_track', 'track']) expect(NOTE).not.toContain(gone);
    expect(NOTE).toMatch(/The need shows with its\ndetail, which is where/);
    expect(NOTE).not.toMatch(/goes in your reply/);
    expect(NOTE).toMatch(/goes to them with send_file, never to an outside file host/);
  });
});

describe('turned', () => {
  it('goes before a message for the agent, and not where there is no page or a command is typed', () => {
    expect(turned(work({ id: 'cs_1' }), 'hi')).toBe(`${TURNED}\n\nhi`);
    expect(turned(work({ id: 'cs_1' }), '/compact')).toBe('/compact');
    expect(turned(work({ id: 'cs_1', role: { name: 'actor' } }), 'hi')).toBe('hi');
    expect(turned(undefined, 'hi')).toBe('hi');
  });
});
