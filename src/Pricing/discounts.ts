/* Automatic discounts: the ONE rule (docs/DISCOUNTS.md).
 *
 * A product can have its own discount, and each product type (Men's Tees,
 * Bigboss Tees...) it is listed in can have one. Each has a percentage and
 * an optional window (start, end; either may be open). At any moment the
 * shopper gets the HIGHEST live one, never two added together.
 *
 *   live = percent > 0 AND (no start OR now >= start) AND (no end OR now < end)
 *
 * The product row carries everything needed (its own discount and a copy of
 * its types' discounts in `typeDiscounts`, kept up to date by
 * refreshProductSummaries), so checkout and every storefront page decide
 * from the same data with the same rule. The storefront mirrors this file:
 * utils/discounts.js (checked against it by a parity test).
 */

export type DiscountSource = 'product' | 'type';

export interface DiscountWindow {
  percent: number;
  startsAt: string | Date | null;
  endsAt: string | Date | null;
}

export interface TypeDiscount extends DiscountWindow {
  typeId: number;
}

export interface DiscountedProduct {
  discountPercentage?: number | null;
  discountStartsAt?: string | Date | null;
  discountEndsAt?: string | Date | null;
  typeDiscounts?: TypeDiscount[] | null;
}

export interface BestDiscount {
  percent: number;
  source: DiscountSource | null;
  typeId: number | null;
  endsAt: number | null; // ms; when this discount stops (null = open)
}

const NONE: BestDiscount = { percent: 0, source: null, typeId: null, endsAt: null };

/** A time as ms since 1970, or null for "open". Unparseable = null. */
export const timeOf = (v: string | Date | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
};

const percentOf = (v: unknown): number => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
};

export const isLive = (w: DiscountWindow, now: number): boolean => {
  if (percentOf(w.percent) <= 0) return false;
  const start = timeOf(w.startsAt);
  const end = timeOf(w.endsAt);
  return (start === null || now >= start) && (end === null || now < end);
};

/** Every discount that could apply to the product, own first. */
export const discountWindows = (
  p: DiscountedProduct,
): (DiscountWindow & { source: DiscountSource; typeId: number | null })[] => [
  {
    source: 'product',
    typeId: null,
    percent: percentOf(p?.discountPercentage),
    startsAt: p?.discountStartsAt ?? null,
    endsAt: p?.discountEndsAt ?? null,
  },
  ...(Array.isArray(p?.typeDiscounts) ? p.typeDiscounts : []).map((t) => ({
    source: 'type' as const,
    typeId: Number(t?.typeId) || null,
    percent: percentOf(t?.percent),
    startsAt: t?.startsAt ?? null,
    endsAt: t?.endsAt ?? null,
  })),
];

/** The discount the shopper gets right now: the highest live one (the
 * product's own wins a tie). */
export function bestDiscount(p: DiscountedProduct, now: number): BestDiscount {
  let best = NONE;
  for (const w of discountWindows(p)) {
    if (!isLive(w, now)) continue;
    if (w.percent > best.percent) {
      best = {
        percent: w.percent,
        source: w.source,
        typeId: w.typeId,
        endsAt: timeOf(w.endsAt),
      };
    }
  }
  return best;
}

/** The next moment the discount may change (a start or end after `now`),
 * or null. The storefront re-draws prices then. */
export function nextDiscountChange(
  p: DiscountedProduct,
  now: number,
): number | null {
  let next: number | null = null;
  for (const w of discountWindows(p)) {
    if (percentOf(w.percent) <= 0) continue;
    for (const t of [timeOf(w.startsAt), timeOf(w.endsAt)]) {
      if (t !== null && t > now && (next === null || t < next)) next = t;
    }
  }
  return next;
}

/** The product as priced right now: discountPercentage = the best live
 * discount (for unitPriceOf / chargedUnitPriceOf). */
export const withBestDiscount = <T extends DiscountedProduct>(
  p: T,
  now: number,
): T & { discountPercentage: number } => ({
  ...p,
  discountPercentage: bestDiscount(p, now).percent,
});

/* ---- checking what an admin sends ---------------------------------- */

// An instant with an explicit offset (or Z): "2026-12-12T10:00:00+06:00".
// Without one the server would guess the time zone (pop-ups use the same
// rule, utils/bdTime.js sends +06:00).
const WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export class DiscountInputError extends Error {}

/**
 * A discount as entered: whole percent 0-100 and an optional window.
 * Returns the values to store (dates as Date or null). 0% clears the
 * window (no discount has no dates). `now` only checks that a NEW end isn't
 * already over. `previous`: the stored window; a date left as it was is
 * always accepted (re-saving a product whose sale ended, to change its name
 * say, keeps that end as it was).
 */
export function parseDiscountInput(
  input: { percent: unknown; startsAt?: unknown; endsAt?: unknown },
  now: number,
  previous: { startsAt?: string | Date | null; endsAt?: string | Date | null } = {},
): { percent: number; startsAt: Date | null; endsAt: Date | null } {
  const raw = input.percent;
  const n = typeof raw === 'string' && raw.trim() === '' ? 0 : Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    throw new DiscountInputError('Discount must be a whole number from 0 to 100.');
  }
  if (n === 0) return { percent: 0, startsAt: null, endsAt: null };
  const date = (v: unknown, what: string, stored: number | null): Date | null => {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string' || !WITH_OFFSET.test(v.trim())) {
      throw new DiscountInputError(
        `The discount ${what} must be a date and time with its time zone (Bangladesh time).`,
      );
    }
    const t = Date.parse(v.trim());
    if (!Number.isFinite(t)) {
      throw new DiscountInputError(`The discount ${what} is not a valid date.`);
    }
    // Whole minutes only (the admin form has no seconds): shop pages redraw
    // prices on every minute of the server's clock, so a discount starts and
    // ends on the page exactly when checkout starts and stops charging it.
    if (t % 60_000 !== 0 && t !== stored) {
      throw new DiscountInputError(`The discount ${what} must be on a whole minute (no seconds).`);
    }
    return new Date(t);
  };
  const storedEnd = timeOf(previous.endsAt ?? null);
  const startsAt = date(input.startsAt, 'start', timeOf(previous.startsAt ?? null));
  const endsAt = date(input.endsAt, 'end', storedEnd);
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
    throw new DiscountInputError('The discount must end after it starts.');
  }
  if (endsAt && endsAt.getTime() <= now && endsAt.getTime() !== storedEnd) {
    throw new DiscountInputError('The discount end has already passed.');
  }
  return { percent: n, startsAt, endsAt };
}

/** "Live", "Scheduled", "Ended" or "None", for admin labels. */
export function discountStatus(
  w: DiscountWindow,
  now: number,
): 'live' | 'scheduled' | 'ended' | 'none' {
  if (percentOf(w.percent) <= 0) return 'none';
  if (isLive(w, now)) return 'live';
  const start = timeOf(w.startsAt);
  return start !== null && now < start ? 'scheduled' : 'ended';
}
