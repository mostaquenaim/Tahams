// Reading Pathao's "user success" answer and the phone number sent to it.
// Pure functions, so they are testable without calling Pathao.

export type DeliveryHistory = {
  phone: string;
  // false: Pathao answered but has no record for this number
  found: boolean;
  // null when Pathao gives only a rating, not the counts
  total: number | null;
  delivered: number | null;
  notDelivered: number | null;
  successRatio: number | null; // percent, one decimal
  rating: string | null;
};

// "+880 1712-345678", "8801712345678" -> "01712345678"; null if not a
// Bangladeshi mobile number
export function normalizeBdPhone(input: unknown): string | null {
  const digits = String(input ?? '').replace(/\D/g, '');
  const local = digits.replace(/^(00)?88(?=01)/, '');
  return /^01[3-9]\d{8}$/.test(local) ? local : null;
}

const toCount = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

// null: the answer has a shape we don't know. The caller must report that as
// an error, never as "0 orders": this endpoint is undocumented and can change.
export function parseUserSuccess(
  phone: string,
  body: any,
): DeliveryHistory | null {
  const data = body?.data;
  if (!data || typeof data !== 'object') return null;

  const empty: DeliveryHistory = {
    phone,
    found: false,
    total: null,
    delivered: null,
    notDelivered: null,
    successRatio: null,
    rating: null,
  };
  // For some numbers Pathao leaves `customer` (the counts) out and sends
  // only { version, address_book, customer_rating }.
  const customer = data.customer ?? {};
  const rawRating = customer.customer_rating ?? data.customer_rating;
  const noRating = rawRating === null || rawRating === '';
  if (!rawRating && (data.customer === null || (!data.customer && noRating))) {
    return empty;
  }

  const rating =
    typeof rawRating === 'string' && rawRating.trim() ? rawRating.trim() : null;
  const total = toCount(customer.total_delivery);
  const delivered = toCount(customer.successful_delivery);

  if (total === null || delivered === null || delivered > total) {
    return rating ? { ...empty, found: true, rating } : null;
  }
  if (total === 0) return { ...empty, found: Boolean(rating), rating };

  return { phone, found: true, ...withRatio(total, delivered), rating };
}

export const withRatio = (total: number | null, delivered: number | null) => ({
  total,
  delivered,
  notDelivered: total === null ? null : total - delivered,
  successRatio: total ? Math.round((delivered / total) * 1000) / 10 : null,
});

// "12,15,15,x" -> [12, 15]: the Orders page asks for at most one page of
// orders, so anything past the cap is dropped
export const MAX_ORDER_IDS = 200;
export const parseOrderIds = (input: unknown): number[] => {
  const ids = String(input ?? '')
    .split(',')
    .filter((id) => /^\d{1,9}$/.test(id))
    .map(Number);
  return [...new Set(ids)].slice(0, MAX_ORDER_IDS);
};
