import { describe, expect, it } from 'vitest';
import { FakeGateway, GatewayUnavailableError } from './gateway.js';

const charge = (gateway: FakeGateway, token: string, idempotencyKey = 'key-1') =>
  gateway.charge({ idempotencyKey, token, amountCents: 4890 });

describe('FakeGateway', () => {
  it('approves, declines and refuses for lack of funds by token', async () => {
    const gateway = new FakeGateway();
    expect((await charge(gateway, 'tok_approved', 'a')).status).toBe('approved');
    expect(await charge(gateway, 'tok_declined', 'b')).toEqual({
      status: 'declined',
      reason: 'card_declined',
    });
    expect(await charge(gateway, 'tok_insufficient_funds', 'c')).toEqual({
      status: 'declined',
      reason: 'insufficient_funds',
    });
  });

  it('fails twice before approving a flaky charge', async () => {
    const gateway = new FakeGateway();
    await expect(charge(gateway, 'tok_flaky')).rejects.toBeInstanceOf(GatewayUnavailableError);
    await expect(charge(gateway, 'tok_flaky')).rejects.toBeInstanceOf(GatewayUnavailableError);
    expect((await charge(gateway, 'tok_flaky')).status).toBe('approved');
  });

  it('returns the first result when the same charge is retried', async () => {
    const gateway = new FakeGateway();
    const first = await charge(gateway, 'tok_approved');
    expect(await charge(gateway, 'tok_approved')).toBe(first);
  });
});
