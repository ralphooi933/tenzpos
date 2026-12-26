import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { approvalBinding, makeApprovalProof } from '../../../src/counter/sync/approval';

describe('the approval proof binding', () => {
  const key = new Uint8Array(32).fill(7);
  const scope = { shopId: '00000000-0000-4000-8000-000000000001', deviceId: 'T1' };

  it('names the shop and the device in the signed message', () => {
    expect(approvalBinding('cash', scope, 'a1', 500, 'sup1', 1700000000000)).toBe(
      'tz2|cash|00000000-0000-4000-8000-000000000001|T1|a1|500|sup1|1700000000000',
    );
  });

  it('is an HMAC-SHA256 of that message, and differs per shop and per device', () => {
    const p = makeApprovalProof(key, 'cash', scope, 'a1', 500, 'sup1', 1700000000000);
    const want = createHmac('sha256', Buffer.from(key)).update(approvalBinding('cash', scope, 'a1', 500, 'sup1', 1700000000000)).digest('hex');
    expect(p).toEqual({ approverId: 'sup1', ts: 1700000000000, mac: want });
    expect(makeApprovalProof(key, 'cash', { ...scope, deviceId: 'T2' }, 'a1', 500, 'sup1', 1700000000000).mac).not.toBe(p.mac);
    expect(makeApprovalProof(key, 'cash', { ...scope, shopId: 'other' }, 'a1', 500, 'sup1', 1700000000000).mac).not.toBe(p.mac);
  });
});
