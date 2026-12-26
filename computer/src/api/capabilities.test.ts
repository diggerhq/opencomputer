import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { capabilities } from './capabilities.js';

// schema/capabilities.v1.json is the published list: blue vendors it and tests its HTTP copy against the same file
// (review r2 P2-5), so the attach result and GET /capabilities cannot drift apart unnoticed.
const FIXTURE = path.resolve(import.meta.dirname, '../../schema/capabilities.v1.json');

describe('capabilities', () => {
  it('equals the published fixture', () => {
    expect(capabilities()).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
  });
});
