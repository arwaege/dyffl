/**
 * @entity order
 * @holds An order's id and total.
 */
export interface Order {
  id: string;
  total: number;
}

/** @mechanic order-format */
export function useOrders(): Order[] {
  return [{ id: '1', total: 10 }];
}

/**
 * @mechanic order-format
 * @responsibility Show money totals.
 */
export function formatTotal(total: number): string {
  return total.toFixed(2);
}
