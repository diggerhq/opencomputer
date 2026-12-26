// Prompts and session roles (work 112, "Prompts"): who a prompt waits on, who
// may click it, and that a typed reply from any driver still declines it.

import { describe, expect, it } from 'vitest';
import { mayAnswer } from './prompts.js';

describe('mayAnswer', () => {
  it('refuses a driver’s click only when the prompt waits on someone else', () => {
    expect(mayAnswer({ asked: 'U2' }, 'driver', 'U3')).toBe(false);
    expect(mayAnswer({}, 'driver', 'U3')).toBe(false);
    expect(mayAnswer({ asked: 'U2' }, 'driver', 'U2')).toBe(true);
    expect(mayAnswer({ asked: 'U2' }, 'owner', 'U1')).toBe(true);
    expect(mayAnswer({ asked: 'U2' }, undefined, 'U3')).toBe(true);
  });
});
