import { describe, expect, it } from 'vitest';
import {
  createArgs,
  HELPER_SCOPE,
  helperArgs,
} from './podman-args.js';

const id = '0123456789abcdef';
const run = `/run/slack-presence/sandbox/${id}`;

describe('podman argv (work 103, "Podman commands")', () => {
  it('create mounts no workspace, no clone and nothing else of the model proxy', () => {
    const binds = createArgs({ id, run, dataDir: '/data', image: 'i', abi: '2', modelSocket: '/run/oc-modelproxy/api.sock' }).flatMap((a, i, all) => (all[i - 1] === '-v' ? [a] : []));
    expect(binds).toHaveLength(4);
    expect(binds.some((b) => /people|sessions|control\.sock|bindings/.test(b))).toBe(false);
  });

  it('a helper container sees one person\'s clones, no home, a network only when asked, and is ended by Podman', () => {
    const h = { person: 'pat', people: '/data/people', run: '/run/sp/helper', image: 'img:1', network: false, timeoutS: 60, sh: ['/opt/slack-presence/releases/r1/bin/ws-inspect.sh', '--only=state', '/clones', '/workspace', 'a'] };
    const a = helperArgs({ ...h, binds: [{ src: '/data/people/pat/sessions/k', dst: '/workspace', ro: true }, { src: '/data/people/pat/wt/k/a', dst: '/clones/a/.git/worktrees' }] });
    expect(a.slice(0, 2)).toEqual(['run', '--rm']);
    expect(a).toEqual(expect.arrayContaining(['--label', 'sp.helper=pat', '--user', '1500:1500', '--network=none', '--timeout', '60', '--log-driver=none', '--env', 'SP_TOKEN_SOCKET=/run/sp/helper/token.sock', '--env', 'HOME=/tmp']));
    expect(a.filter((x, i) => a[i - 1] === '-v')).toEqual([
      '/data/people/pat/ws:/clones', '/run/sp/helper:/run/sp/helper', '/opt/slack-presence:/opt/slack-presence:ro',
      '/data/people/pat/sessions/k:/workspace:ro', '/data/people/pat/wt/k/a:/clones/a/.git/worktrees',
    ]);
    expect(a.slice(-8)).toEqual(['--entrypoint', '/bin/sh', 'img:1', ...h.sh]);
    expect(a).not.toContain('--interactive');
    expect(a).not.toContain('--name');
    expect(helperArgs({ ...h, name: 'sp-files-ab12' }).slice(0, 4)).toEqual(['run', '--rm', '--name', 'sp-files-ab12']);
    const net = helperArgs({ ...h, network: true, stdin: true });
    expect(net).toContain('--network=pasta');
    expect(net[2]).toBe('--interactive');
    expect(HELPER_SCOPE.slice(0, 3)).toEqual(['/usr/bin/systemd-run', '--user', '--scope']);
  });
});
