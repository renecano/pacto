export interface UserRow {
  id: string;
  name: string;
  email: string;
}

export interface OrderRow {
  id: string;
  userId: string;
  items: { sku: string; qty: number; priceCents: number }[];
}

const users = new Map<string, UserRow>();
const orders = new Map<string, OrderRow>();

export const cache = new Map<string, UserRow>();

export const db = {
  users: {
    async find(id: string): Promise<UserRow> {
      const row = users.get(id);
      if (!row) throw new Error(`user ${id} not found`);
      return row;
    },
    async findOrFail(id: string): Promise<UserRow> {
      return db.users.find(id);
    },
    async all(): Promise<UserRow[]> {
      return [...users.values()];
    },
  },
  orders: {
    async insert(row: OrderRow): Promise<OrderRow> {
      orders.set(row.id, row);
      return row;
    },
  },
};
