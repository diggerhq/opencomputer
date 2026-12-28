import { describe, expect, it } from 'vitest';
import { loadHostConfig } from './host-config.js';

const load = (env: NodeJS.ProcessEnv) => loadHostConfig(env, 64 * 2 ** 30, 'darwin');

describe('SP_OLD_RELEASE_IDLE_MS', () => {
  it('is unset by default, so release.ts decides', () => {
    expect(load({}).config.oldReleaseIdleMs).toBeUndefined();
    expect(load({ SP_OLD_RELEASE_IDLE_MS: ' ' }).config.oldReleaseIdleMs).toBeUndefined();
  });

  it('takes 0, which is not "unset"', () => {
    expect(load({ SP_OLD_RELEASE_IDLE_MS: '0' })).toMatchObject({ config: { oldReleaseIdleMs: 0 }, warnings: [] });
    expect(load({ SP_OLD_RELEASE_IDLE_MS: '90000' }).config.oldReleaseIdleMs).toBe(90000);
  });

  it('warns about a value that is not a time and keeps the default', () => {
    const { config, warnings } = load({ SP_OLD_RELEASE_IDLE_MS: 'soon' });
    expect(config.oldReleaseIdleMs).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('SP_OLD_RELEASE_IDLE_MS=soon');
  });
});
