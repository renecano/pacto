import { db } from './db';

export interface OrderItem {
  sku: string;
  qty: number;
  priceCents: number;
}

export interface Order {
  id: string;
  userId: string;
  items: OrderItem[];
}

export async function createOrder(userId: string, items: OrderItem[]): Promise<Order> {
  const order = { id: `ord_${Date.now()}`, userId, items };
  await db.orders.insert(order);
  return order;
}

export function orderTotal(order: Order): number {
  return order.items.reduce((sum, i) => sum + i.qty * i.priceCents, 0);
}
