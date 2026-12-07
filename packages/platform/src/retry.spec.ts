import { describe, expect, it } from 'vitest';
import { decideRetry } from './retry.js';

const delays = [1_000, 5_000, 30_000];

describe('decideRetry', () => {
  it('walks through the delays, one retry queue per delay', () => {
    expect(decideRetry('inventory', 1, delays, false)).toEqual({
      action: 'retry',
      delayMs: 1_000,
      queue: 'inventory.retry.1000ms',
    });
    expect(decideRetry('inventory', 3, delays, false)).toEqual({
      action: 'retry',
      delayMs: 30_000,
      queue: 'inventory.retry.30000ms',
    });
  });

  it('dead-letters after the last delay', () => {
    expect(decideRetry('inventory', 4, delays, false)).toEqual({
      action: 'dead-letter',
      queue: 'inventory.dead-letter',
    });
  });

  it('dead-letters permanent failures right away', () => {
    expect(decideRetry('payments', 1, delays, true).action).toBe('dead-letter');
  });

  it('dead-letters on the first failure when retries are disabled', () => {
    expect(decideRetry('orders', 1, [], false).action).toBe('dead-letter');
  });
});
