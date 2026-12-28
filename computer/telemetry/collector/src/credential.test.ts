import { describe, expect, it } from 'vitest';
import { generateKeys, sign, verify } from './credential.js';

const NOW = 1_800_000_000;
const claims = { org_id: 'org_1', host_id: 'host-a', exp: NOW + 3600 };

describe('verify', () => {
  it('rejects edited claims under a valid signature', async () => {
    const k = await generateKeys();
    const [v, , sig] = (await sign(claims, k.privateKey)).split('.');
    const forged = btoa(JSON.stringify({ ...claims, org_id: 'org_2' })).replace(/=+$/, '');
    expect(await verify(`${v}.${forged}.${sig}`, k.publicKey, NOW, new Set())).toBeUndefined();
  });
});
