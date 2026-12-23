import { describe, expect, it } from 'vitest';
import { loadCiConfig } from './config.js';

describe('loadCiConfig', () => {
  it('has defaults', () => {
    const { config, warnings } = loadCiConfig({});
    expect(warnings).toEqual([]);
    expect(config).toMatchObject({
      root: '/data/ci', shm: '/dev/shm/oc-ci', slots: 4, golden: 'current', restoreMode: 'ondemand_no_background_fetch_pages',
      control: '/run/oc-ci/control.sock', guestPort: 1024, jobTimeoutMs: 360 * 60_000,
      burstSlots: 8, burstMinFreeMiB: 10240, burstStartReserveMiB: 2048, sliceCgroup: '/sys/fs/cgroup/ci.slice',
    });
  });

  it('keeps the burst total at least the guaranteed', () => {
    expect(loadCiConfig({ OC_CI_SLOTS: '12' })).toMatchObject({ config: { slots: 12, burstSlots: 12 }, warnings: [] });
    const { config, warnings } = loadCiConfig({ OC_CI_SLOTS: '4', OC_CI_BURST_SLOTS: '2' });
    expect(config.burstSlots).toBe(4);
    expect(warnings).toEqual([expect.stringMatching(/no burst/)]);
  });

  it('warns and keeps the default for a bad tunable', () => {
    const { config, warnings } = loadCiConfig({ OC_CI_SLOTS: 'four', OC_CI_RESTORE_MODE: 'fast', OC_CI_JOB_TIMEOUT_MIN: '99999' });
    expect(config.slots).toBe(4);
    expect(config.restoreMode).toBe('ondemand_no_background_fetch_pages');
    expect(config.jobTimeoutMs).toBe(72 * 60 * 60_000);
    expect(warnings).toHaveLength(3);
  });

  it('takes good values', () => {
    const { config } = loadCiConfig({ OC_CI_SLOTS: '8', OC_CI_GOLDEN: 'noble-2x8.1', OC_CI_RESTORE_MODE: 'copyonwrite', OC_CI_ROOT: '/ci' });
    expect(config).toMatchObject({ slots: 8, golden: 'noble-2x8.1', restoreMode: 'copyonwrite', root: '/ci' });
  });

  it('refuses a golden name that is a path', () => {
    for (const g of ['../etc', 'a/b', 'A', '.hidden']) expect(() => loadCiConfig({ OC_CI_GOLDEN: g })).toThrow();
  });
});
