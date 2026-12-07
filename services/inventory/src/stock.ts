export interface Requested {
  sku: string;
  quantity: number;
}

export interface Shortage {
  sku: string;
  requested: number;
  available: number;
}

/** Items that cannot be served. Empty means the whole order fits. Unknown skus count as zero. */
export function shortages(requested: Requested[], available: Map<string, number>): Shortage[] {
  return requested
    .map((item) => ({ sku: item.sku, requested: item.quantity, available: available.get(item.sku) ?? 0 }))
    .filter((item) => item.available < item.requested);
}
