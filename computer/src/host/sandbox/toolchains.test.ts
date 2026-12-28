// Work 183: the isolation boundary of a thread's toolchain. The flake is the host's, from names it checked;
// a lock from the bucket pins nixpkgs alone.
import { describe, expect, it } from 'vitest';
import { PACKAGE, cleanLock, template } from './toolchains.js';

const rev = 'a'.repeat(40);
const narHash = `sha256-${'A'.repeat(43)}=`;
const lock = (extra: object = {}) =>
  JSON.stringify({ nodes: { nixpkgs: { locked: { type: 'github', owner: 'NixOS', repo: 'nixpkgs', rev, narHash } }, root: { inputs: { nixpkgs: 'nixpkgs' } }, ...extra }, root: 'root', version: 7 });
describe('toolchains', () => {
  it('names nixpkgs attributes only, quoted, never a builtin or an expression', () => {
    for (const bad of ['a b', 'x;', '"x"', '$x', 'a..b', '.a', 'a/b', '(import ./x)']) expect(PACKAGE.test(bad)).toBe(false);
    expect(template(['ripgrep', 'python312Packages.numpy'])).toContain('paths = [ pkgs."ripgrep" pkgs."python312Packages"."numpy" ];');
  });

  it('keeps a lock of nixpkgs on GitHub alone', () => {
    expect(JSON.parse(cleanLock(lock())!).nodes.nixpkgs.locked.rev).toBe(rev);
    expect(cleanLock(lock({ evil: { locked: { type: 'path', path: '/' } } }))).toBeUndefined();
    expect(cleanLock(lock().replace('"github"', '"path"'))).toBeUndefined();
    expect(cleanLock(lock().replace('NixOS', 'someone'))).toBeUndefined();
  });
});
