/* Stock rules used when an order is placed or a cart quantity changes.
 *
 * A stock row is product_size_category (product x category x size).
 * Its quantity is the number left: 0 means SOLD OUT. (Before this, the
 * order code treated 0 as "stock not tracked" and let any quantity through;
 * the storefront already showed 0 as sold out.)
 */

/** Cart lines store the size by name. Empty / missing = the product has no sizes. */
export const normalizeSizeName = (size: unknown): string | null => {
  if (size === null || size === undefined) return null;
  const s = String(size).trim();
  return s === '' ? null : s;
};

/** A cart line quantity the order may use: a whole number, at least 1.
 * (0 used to be accepted, which put a ৳0 line into the order.) */
export const isValidLineQuantity = (q: unknown): boolean =>
  q !== null &&
  q !== '' &&
  typeof q !== 'boolean' &&
  Number.isInteger(Number(q)) &&
  Number(q) >= 1;

/** Most of one item (one cart line) a customer can order at a time. Same
 * limit as the product page and the cart page. */
export const MAX_LINE_QUANTITY = 10;

export const tooManyMessage = (label?: string) =>
  label
    ? `You can order up to ${MAX_LINE_QUANTITY} of ${label} at a time. Please lower the quantity in your cart.`
    : `You can order up to ${MAX_LINE_QUANTITY} of this item at a time.`;

/**
 * "In stock" label after stock went up.
 *
 * Turns the label back on only when the product was SOLD OUT before this
 * change, i.e. everything in stock now is what was just added. A product
 * the admin marked out of stock while it still had stock stays that way.
 */
export const cameBackInStock = (totalBefore: number, totalAfter: number) =>
  totalBefore <= 0 && totalAfter > 0;

/**
 * "In stock" label after the admin saves the edit-product form.
 *   - 0 stock left: always out of stock, whatever the checkbox says
 *   - it was out of stock only because it had sold out, and the admin
 *     added stock without touching the (unticked) checkbox: in stock again
 *   - otherwise: what the admin ticked
 */
export function inStockAfterEdit(o: {
  ticked: boolean;
  wasInStock: boolean;
  totalBefore: number;
  totalAfter: number;
}): boolean {
  if (o.totalAfter <= 0) return false;
  if (!o.ticked && !o.wasInStock && o.totalBefore <= 0) return true;
  return o.ticked;
}

/**
 * Units of one order line to put back in stock.
 * `taken` is null for lines ordered before stock was recorded per line -
 * the old code sometimes sold without taking stock, so those are never
 * put back automatically (it could add stock that never left).
 */
export function unitsToPutBack(
  taken: number | null | undefined,
  alreadyPutBack: number | null | undefined,
  wanted: number | 'all',
): number {
  if (taken === null || taken === undefined) return 0;
  const left = Math.max(0, Number(taken) - (Number(alreadyPutBack) || 0));
  const n = wanted === 'all' ? left : Math.floor(Number(wanted) || 0);
  return Math.max(0, Math.min(n, left));
}

/**
 * How many lines each product has, lowest product id first.
 *
 * Used for salesCount (+1 per line, as before). Locking product rows in a
 * fixed order matters: two orders touching the same two products through
 * DIFFERENT sizes share no stock row, so nothing else serialises them, and
 * updating the products in cart order could deadlock.
 */
export function linesPerProduct(productIds: number[]): [number, number][] {
  const counts = new Map<number, number>();
  for (const id of productIds) counts.set(id, (counts.get(id) || 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0] - b[0]);
}

/** Cart ids to claim: unique, lowest first (same lock order for every order). */
export const uniqueSortedIds = (ids: unknown[]): number[] =>
  [...new Set(ids.map(Number))].sort((a, b) => a - b);

export interface StockLine {
  stockRowId: number;
  quantity: number;
  label: string; // e.g. `"Black Tee" (size S)`, for messages
}

/**
 * Total quantity per stock row, lowest row id first.
 *
 * Totals: two cart lines of the same size are checked against the stock
 * together (checking them one by one let 2 + 2 through with 2 in stock).
 * Order: every order takes its row locks in the same order, so two orders
 * sharing rows can't deadlock.
 */
export function totalPerStockRow(lines: StockLine[]): StockLine[] {
  const byRow = new Map<number, StockLine>();
  for (const l of lines) {
    const prev = byRow.get(l.stockRowId);
    if (prev) prev.quantity += l.quantity;
    else byRow.set(l.stockRowId, { ...l });
  }
  return [...byRow.values()].sort((a, b) => a.stockRowId - b.stockRowId);
}

/** Customer-facing message when the order asks for more than is left. */
export function notEnoughStockMessage(
  label: string,
  available: number,
  requested: number,
) {
  if (available <= 0) {
    return `Sorry, ${label} just sold out. Please remove it from your cart.`;
  }
  return `Sorry, only ${available} of ${label} left in stock, and your order has ${requested}. Please lower the quantity in your cart.`;
}

/** Adding to the cart (or raising a cart line) would go past the stock.
 * `inCart`: units of the same colour and size already in the cart. */
export function cartLimitMessage(left: number, inCart: number) {
  if (inCart <= 0) {
    return `Sorry, only ${left} left in this size.`;
  }
  if (inCart >= left) {
    return `Your cart already has all ${left} left in this size.`;
  }
  return `Sorry, only ${left} left in this size, and your cart already has ${inCart}. You can add ${left - inCart} more.`;
}

export const noLongerAvailableMessage = (label: string) =>
  `Sorry, ${label} is no longer available. Please remove it from your cart.`;

export const lineLabel = (productName: string, size: string | null) =>
  size ? `"${productName}" (size ${size})` : `"${productName}"`;
