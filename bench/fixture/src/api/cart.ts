export interface CartItem {
  sku: string;
  qty: number;
}

export class Cart {
  private items: CartItem[] = [];

  addItem(sku: string, qty: number): void {
    const existing = this.items.find((i) => i.sku === sku);
    if (existing) existing.qty += qty;
    else this.items.push({ sku, qty });
  }

  count(): number {
    return this.items.reduce((n, i) => n + i.qty, 0);
  }
}
