import { orderTotal, type Order } from '../api/orders';
import { formatMoney } from '../lib/format';

export function renderTotal(order: Order): string {
  return `<strong>${formatMoney(orderTotal(order))}</strong>`;
}
