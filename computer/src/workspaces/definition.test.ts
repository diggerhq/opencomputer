import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-def-'));
process.env.SP_DATA = data;
const { isOnGitHub, loadDefinition, repoSlug, saveGatewayDefinition, validateDefinition } = await import(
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

describe("a repository on GitHub", () => {
  const on = (remote: string) => isOnGitHub({ name: 'r', remote });

  it.each([
    ['https://github.com/acme/secret', 'acme/secret'],
    ['https://github.com/acme/secret.git', 'acme/secret'],
    ['https://GitHub.com/Acme_co/my.site-2', 'Acme_co/my.site-2'],
    ['https://github.com/acme/.github', 'acme/.github'],
  ])('%s is one', (remote, slug) => {
    expect(on(remote)).toBe(true);
    expect(repoSlug(remote)).toBe(slug);
  });

  // `repoSlug` says acme/secret of nearly all of these: none may stand for that repository.
  it.each([
    'https://github.com/x/y/acme/secret',
    'https://github.com/acme/site?x=/acme/secret',
    'https://github.com/acme/site#/acme/secret',
    'https://github.com/x/../acme/secret',
    'https://github.com/acme/site/../../acme/secret',
    'https://github.com//acme/secret',
    'https://github.com/acme/secret/',
    'https://github.com/acme/secret.git/',
    'https://github.com/acme/%73ecret',
    'https://github.com/acme/secret\n',
    'https://github.com/acme/..',
    'https://github.com/acme/.git',
    'https://github.com/acme',
    'https://github.com.evil.example/acme/secret',
    'https://github.community/acme/secret',
    'https://githubXcom/acme/secret',
    'https://evil.example/github.com/acme/secret',
    'https://evil.example/?https://github.com/acme/secret',
    'https://github.com@evil.example/acme/secret',
    'https://github.com:8443/acme/secret',
    'https://token@github.com/acme/secret',
    'http://github.com/acme/secret',
    'ssh://git@github.com/acme/secret',
    'git@github.com:acme/secret.git',
    'file:///github.com/acme/secret',
  ])('%s is not', (remote) => expect(on(remote)).toBe(false));
});
