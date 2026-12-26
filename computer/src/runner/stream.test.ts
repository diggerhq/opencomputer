import { describe, expect, it } from 'vitest';
import { ReminderFilter } from './stream.js';

describe('ReminderFilter', () => {
  it('drops a reminder split across deltas', () => {
    const f = new ReminderFilter();
    const out = ['a<system-', 'reminder>sec', 'ret</system-rem', 'inder>b'].map((d) => f.push(d)).join('') + f.flush();
    expect(out).toBe('ab');
  });

  it('holds back a possible partial tag and releases it when it was not one', () => {
    const f = new ReminderFilter();
    expect(f.push('x <sys')).toBe('x ');
    expect(f.push('tem is fine')).toBe('<system is fine');
    expect(f.flush()).toBe('');
  });
});
