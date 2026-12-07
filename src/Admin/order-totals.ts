/* Order totals after items are cancelled or returned.
 *
 * A cart line on an order keeps:
 *   - Quantity     units still on the order (lowered by approved requests,
 *                  0 once the whole order is cancelled/returned)
 *   - totalPrice   what the customer pays for those units. Every total
 *                  (order pages, dashboard, courier amount) adds this up.
 * and, saved at checkout so the original order is never lost:
 *   - orderedQuantity, orderedTotalPrice, unitPrice
 *
 * Lines ordered before these were saved have them NULL; see
 * snapshotForOldLine.
 */

/** One unit's price: same formula as checkout and the storefront
 * (utils/pricing.js): price - discount% + vat%. Not rounded. */
export const unitPriceOf = (product: {
  sellingPrice?: number;
  discountPercentage?: number;
  vatPercentage?: number;
}): number =>
  product.sellingPrice -
  (product.sellingPrice * product.discountPercentage) / 100 +
  (product.sellingPrice * product.vatPercentage) / 100;

/** What one unit is charged at checkout: unitPriceOf rounded UP to whole
 * taka, so a line is exactly unit x quantity and the shop shows one price
 * everywhere (product page, cart, checkout: ৳391, and 10 pcs = ৳3,910).
 * Lines ordered before this kept a fractional unitPrice; lineTotalFor still
 * prices those as before. Rounded to 6 places first, so float noise
 * (949.0000000001) doesn't add a taka. Same as utils/pricing.js unitPrice. */
export const chargedUnitPriceOf = (product: {
  sellingPrice?: number;
  discountPercentage?: number;
  vatPercentage?: number;
}): number => Math.ceil(Math.round(unitPriceOf(product) * 1e6) / 1e6);

export interface LinePricing {
  orderedQuantity: number | null;
  orderedTotalPrice: number | null;
  unitPrice: number | null;
}

const isNum = (n: unknown): n is number =>
  n !== null && n !== undefined && Number.isFinite(Number(n));

/**
 * What `remaining` units of a line cost, or null when the line has no
 * saved original (it can't be priced safely).
 *
 *   - 0 units: 0
 *   - all units still there: exactly the original line total
 *   - unit price saved at checkout: ceil(unitPrice x remaining), the same
 *     price a fresh order of that many would get
 *   - older lines (no unit price): the original total shared out per unit,
 *     ceil(total x remaining / ordered), in whole-number maths
 * Never more than the original line total.
 */
export function lineTotalFor(p: LinePricing, remaining: number): number | null {
  const r = Math.floor(Number(remaining) || 0);
  if (r <= 0) return 0;
  if (!isNum(p.orderedQuantity) || !isNum(p.orderedTotalPrice)) return null;
  const ordered = Number(p.orderedQuantity);
  const total = Number(p.orderedTotalPrice);
  if (ordered < 1 || total < 0) return null;
  if (r >= ordered) return total;
  const fromUnit =
    isNum(p.unitPrice) && Number(p.unitPrice) >= 0
      ? Math.ceil(Number(p.unitPrice) * r)
      : Math.ceil((total * r) / ordered);
  return Math.min(total, Math.max(0, fromUnit));
}

/**
 * The original for a line ordered before it was saved at checkout, taken
 * from what the line holds now - or null when that isn't the original.
 *
 * `oldApprovals` = requests on this line approved by the old code (it took
 * units off without recording how many, sometimes twice for one request),
 * so after one of those the line's quantity no longer matches its total.
 */
export function snapshotForOldLine(
  line: { Quantity: number; totalPrice: number },
  oldApprovals: number,
): LinePricing | null {
  if (oldApprovals > 0) return null;
  const q = Number(line.Quantity);
  const t = Number(line.totalPrice);
  if (!Number.isInteger(q) || q < 1 || !isNum(t) || t < 0) return null;
  return { orderedQuantity: q, orderedTotalPrice: t, unitPrice: null };
}

/**
 * Has the order left the shop? Then the courier has been booked or paid, so
 * the delivery fee stays even when every item comes back. When in doubt
 * (booked with the courier) it counts as shipped: keeping the fee is the
 * safe side - nothing is collected on an order with nothing in it.
 */
export const hasShipped = (h: {
  droppedOffDate?: Date | string | null;
  outDate?: Date | string | null;
  deliveredDate?: Date | string | null;
  returnDate?: Date | string | null;
  courierInfo?: unknown;
  courierInfoId?: unknown;
}): boolean =>
  !!(
    h.droppedOffDate ||
    h.outDate ||
    h.deliveredDate ||
    h.returnDate ||
    h.courierInfo ||
    h.courierInfoId
  );
