import { describe, expect, it } from 'vitest';
import { encodeActionId } from '../action-ids.js';
import { actionId } from '../../contracts/slack/ask-prompts.js';

describe('a button id', () => {
  it('has the bytes the gateway decodes, for any session key', () => {
    for (const key of ['C1-1.0', 'T0ABC:C09XYZ:1766900000.123456', 'a', 'ab', 'abc', 'k?~ÿ→', ''])
      for (const value of ['allow', '0.1', 'mode:acceptEdits']) expect(actionId(key, 'ask_1', value)).toBe(encodeActionId(key, 'ask_1', value));
  });
});
