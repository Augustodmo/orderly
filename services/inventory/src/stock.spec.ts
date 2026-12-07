import { describe, expect, it } from 'vitest';
import { shortages } from './stock.js';

describe('shortages', () => {
  const available = new Map([
    ['CAF-BOURBON-250', 10],
    ['ACE-MOEDOR', 0],
  ]);

  it('is empty when every item fits', () => {
    expect(shortages([{ sku: 'CAF-BOURBON-250', quantity: 10 }], available)).toEqual([]);
  });

  it('lists what is short, with how much is left', () => {
    expect(
      shortages(
        [
          { sku: 'CAF-BOURBON-250', quantity: 11 },
          { sku: 'ACE-MOEDOR', quantity: 1 },
        ],
        available,
      ),
    ).toEqual([
      { sku: 'CAF-BOURBON-250', requested: 11, available: 10 },
      { sku: 'ACE-MOEDOR', requested: 1, available: 0 },
    ]);
  });

  it('treats an unknown sku as out of stock', () => {
    expect(shortages([{ sku: 'NOPE', quantity: 1 }], available)).toEqual([
      { sku: 'NOPE', requested: 1, available: 0 },
    ]);
  });
});
