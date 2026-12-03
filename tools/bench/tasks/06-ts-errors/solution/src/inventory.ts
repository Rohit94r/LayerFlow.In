export interface Item {
  sku: string;
  name: string;
  quantity: number;
  priceCents: number;
}

/** Total stock value in cents. */
export function totalValue(items: Item[]): number {
  return items.reduce((sum, item) => sum + item.quantity * item.priceCents, 0);
}

export function findItem(items: Item[], sku: string): Item | undefined {
  return items.find((item) => item.sku === sku);
}

export function restock(item: Item, amount: number): Item {
  return { ...item, quantity: item.quantity + amount };
}

export const sample: Item[] = [
  { sku: "A1", name: "Widget", quantity: 3, priceCents: 250 },
  { sku: "B2", name: "Gadget", quantity: 5, priceCents: 1000 },
];
