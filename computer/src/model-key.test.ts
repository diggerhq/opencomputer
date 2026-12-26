import { describe, expect, it } from 'vitest';
import { modelKey, spareKind } from './model-key.js';

// The same vectors as the backend's test (services/managed-agents test/computer-model-profiles.test.ts).
describe('modelKey (design C2)', () => {
  it('is the first 16 hex digits of sha256 over the profile and its variables in name order, joined by NUL', () => {
    // printf 'openrouter\0token=sk-or-test' | sha256sum
    expect(modelKey('openrouter', { token: 'sk-or-test' })).toBe('427939d396f90454');
    // printf 'p\0a=1\0b=2' | sha256sum
    expect(modelKey('p', { b: '2', a: '1' })).toBe('c79bd378f5b5e1f1');
  });
});

describe('spareKind (design C6)', () => {
  it('hashes the harness name and its object as JSON with sorted keys', () => {
    // printf 'claude\0{"promptCacheTtl":"1h","tokenEnv":"ANTHROPIC_API_KEY"}' | sha256sum
    expect(spareKind('claude', { tokenEnv: 'ANTHROPIC_API_KEY', promptCacheTtl: '1h' })).toBe('4213d268b442d1fc');
    // printf 'codex\0{}' | sha256sum
    expect(spareKind('codex', {})).toBe('766c08abd4f9dbf2');
    expect(spareKind('codex', undefined)).toBe('766c08abd4f9dbf2');
  });
});
