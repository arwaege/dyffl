/**
 * @entity order
 * @holds An order's id and its total in euros.
 */
export interface Order {
  id: string;
  total: number;
}

/**
 * @mechanic order-list
 * @responsibility Load the orders a view lists.
 */
export function useOrders(): Order[] {
  return [{ id: '1', total: 10 }];
}

/**
 * @mechanic order-format
 * @responsibility Show money totals.
 */
export function formatTotal(total: number, currency = 'EUR'): string {
  return `${total.toFixed(2)} ${currency}`;
}
