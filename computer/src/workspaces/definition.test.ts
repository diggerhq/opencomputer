import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-def-'));
process.env.SP_DATA = data;
const { loadDefinition, saveGatewayDefinition, validateDefinition } = await import(
  './definition.js'
);

const shipped = path.join(data, 'release', 'definitions', 'opencomputer.json');
mkdirSync(path.dirname(shipped), { recursive: true });
writeFileSync(shipped, JSON.stringify({ name: 'opencomputer', repos: [{ name: 'calvin', remote: 'https://github.com/example-org/calvin' }], rootFiles: { 'AGENTS.md': 'opencomputer/AGENTS.md' } }));

const org = {
  name: 'acme',
  repos: [
    { name: 'api', remote: 'https://github.com/acme/api' },
    { name: 'web', remote: 'https://github.com/acme/web', branch: 'trunk', setup: ['npm ci'] },
  ],
  rootFiles: { 'AGENTS.md': 'org/AGENTS.md' },
};

describe('validateDefinition', () => {
  it('drops a role it does not know, keeping the repository and the rest of the definition', () => {
    const d = validateDefinition(
      { repos: [{ name: 'a', remote: 'https://github.com/o/a', role: 'notes' }, { name: 'b', remote: 'https://github.com/o/b', role: 'knowledge' }] },
      true,
    );
    expect(d.repos).toEqual([
      { name: 'a', remote: 'https://github.com/o/a' },
      { name: 'b', remote: 'https://github.com/o/b', role: 'knowledge' },
    ]);
  });

  it('holds a gateway definition to plain HTTPS remotes and contained root files', () => {
    const file = { repos: [{ name: 'a', remote: 'file:///tmp/a.git' }], rootFiles: { 'AGENTS.md': '/etc/passwd' } };
    expect(() => validateDefinition(file)).not.toThrow();
    expect(() => validateDefinition({ repos: file.repos }, true)).toThrow(/plain HTTPS/);
    expect(() => validateDefinition({ repos: [{ name: 'a', remote: 'https://x-access-token:t@github.com/o/a' }] }, true)).toThrow(/plain HTTPS/);
    expect(() => validateDefinition({ repos: [], rootFiles: file.rootFiles }, true)).toThrow(/inside definitions/);
    expect(() => validateDefinition({ repos: [], rootFiles: { 'AGENTS.md': '../../x' } }, true)).toThrow(/inside definitions/);
  });
});

describe('gateway definition', () => {
  beforeEach(() => {
    process.env.SP_DEFINITION = shipped;
  });
  afterEach(() => {
    delete process.env.SP_DEFINITION;
  });

  it('reports only real changes, keeps the previous on a malformed one, leaves no temp files', () => {
    saveGatewayDefinition(org);
    expect(saveGatewayDefinition(structuredClone(org))).toBe(false);
    expect(() => saveGatewayDefinition({ repos: [{ name: 'api', remote: 'git@github.com:acme/api.git' }] })).toThrow();
    expect(loadDefinition().repos.map((r) => r.name)).toEqual(['api', 'web']);
    expect(saveGatewayDefinition({ ...org, repos: org.repos.slice(1) })).toBe(true);
    expect(loadDefinition().repos.map((r) => r.name)).toEqual(['web']);
    expect(readdirSync(data).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});
