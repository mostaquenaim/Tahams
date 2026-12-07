/* Pure rules for product variants, phase 2 (docs/PRODUCT_VARIANTS.md).
 * No database access, so every edge case is unit tested in
 * variant-stock.plan.spec.ts.
 *
 * From phase 2 a variant is product x COLOUR x SIZE and it holds the stock.
 * The product type (sub-sub-category, e.g. "Half Sleeve, Adults (Men)") is
 * only where the product is listed: stock is shared by every type.
 *
 * product_size_category (psc) rows stay, as the list of (type, size) a
 * product is offered in. Their quantity is no longer stock: it is DERIVED
 * from the variants (total of that size over all colours), so everything
 * that still reads it shows the shared number.
 */

export interface LegacyStockRow {
  id: number;
  categoryId: number | null;
  sizeId: number | null;
  quantity: number;
}

export interface MigratedVariant {
  sizeId: number | null;
  stock: number;
}

export interface DifferingSize {
  sizeId: number | null;
  // every copy, one per stock row, in row order
  copies: number[];
  stock: number;
}

export interface ProductMigrationPlan {
  variants: MigratedVariant[];
  // sizes whose copies in different types were not all equal
  differing: DifferingSize[];
}

export const toStock = (n: unknown): number => {
  const v = Math.trunc(Number(n));
  return Number.isFinite(v) && v > 0 ? v : 0;
};

const sizeOrder = (a: number | null, b: number | null) =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : a - b;

/**
 * The rows that are stock (the rest only list the product in a type).
 * Without any sized row, every row is stock. With sized rows, a size-less
 * row is stock only if it holds some (> 0); size-less rows with 0 are
 * listings.
 */
export function stockRowsOf<T>(
  rows: T[],
  sizeOf: (r: T) => number | null | undefined,
  qtyOf: (r: T) => number,
): T[] {
  const sized = rows.filter((r) => sizeOf(r) !== null && sizeOf(r) !== undefined);
  if (!sized.length) return rows;
  const sizelessStock = rows.filter(
    (r) => (sizeOf(r) === null || sizeOf(r) === undefined) && Number(qtyOf(r)) > 0,
  );
  return [...sized, ...sizelessStock];
}

/**
 * One product's variants from its legacy stock rows.
 *
 * Production data showed stock was COPIED into each type (the same 5 shirts
 * entered as Men = 5 and Women = 5), then drifted as each type sold
 * separately. So the shared stock is the LOWEST copy, never the sum
 * (decision 2026-12-07).
 *
 *   - A product with sizes: one variant per size. A size-less row with 0
 *     next to sized ones only lists the product in a type (production has
 *     many); one with stock is real stock, so it gets a size-less variant
 *     too (from the size-less rows that have stock).
 *   - A product without sizes: one size-less variant.
 *   - No rows: no variants (it can't be ordered today either).
 */
export function planProductMigration(
  rows: LegacyStockRow[],
): ProductMigrationPlan {
  const source = stockRowsOf(rows, (r) => r.sizeId, (r) => r.quantity);
  const bySize = new Map<number | null, number[]>();
  for (const r of [...source].sort((a, b) => a.id - b.id)) {
    const key = r.sizeId ?? null;
    const list = bySize.get(key) || [];
    list.push(Math.trunc(Number(r.quantity)) || 0);
    bySize.set(key, list);
  }
  const variants: MigratedVariant[] = [];
  const differing: DifferingSize[] = [];
  for (const [sizeId, copies] of [...bySize.entries()].sort((a, b) =>
    sizeOrder(a[0], b[0]),
  )) {
    const stock = toStock(Math.min(...copies));
    variants.push({ sizeId, stock });
    if (new Set(copies).size > 1) differing.push({ sizeId, copies, stock });
  }
  return { variants, differing };
}

/* ------------------------------------------------------------------ */
/* The old admin forms (add product / edit product) still send stock   */
/* per type and size. They stay usable for the few minutes between the */
/* backend and the frontend deploy, and from a tab left open.          */
/* ------------------------------------------------------------------ */

export interface LegacyFormEntry {
  categoryId: number;
  sizeId: number | null;
  quantity: number;
}

export interface LegacyFormResult {
  // (type, size) rows the product is offered in
  offered: { categoryId: number; sizeId: number | null }[];
  // shared stock per size; key null = no size
  stock: Map<number | null, number>;
  // sizes the admin entered different numbers for, in different types
  conflicts: { sizeId: number | null; values: number[] }[];
}

/**
 * Parse the old forms' `catsInfo`: [categoryId, [sizeId, qty], ...,
 * categoryId, ...]. A category with no size entries is offered without a
 * size. Throws on anything malformed.
 */
export function parseCatsInfo(raw: unknown): LegacyFormEntry[] {
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      throw new Error('catsInfo is not valid JSON');
    }
  }
  if (!Array.isArray(arr)) throw new Error('catsInfo must be a list');
  const out: LegacyFormEntry[] = [];
  let current: { categoryId: number; any: boolean } | null = null;
  const closeCategory = () => {
    if (current && !current.any) {
      out.push({ categoryId: current.categoryId, sizeId: null, quantity: 0 });
    }
  };
  for (const item of arr) {
    if (Array.isArray(item)) {
      if (!current) throw new Error('catsInfo starts with a size, not a type');
      const [rawSize, rawQty] = item;
      const sizeId =
        rawSize === null || rawSize === undefined || rawSize === ''
          ? null
          : Number(rawSize);
      if (sizeId !== null && !Number.isInteger(sizeId)) {
        throw new Error('catsInfo has a size that is not an id');
      }
      const quantity = Number(rawQty ?? 0);
      if (!Number.isInteger(quantity) || quantity < 0) {
        throw new Error('Stock must be a whole number, 0 or more.');
      }
      out.push({ categoryId: current.categoryId, sizeId, quantity });
      current.any = true;
    } else {
      closeCategory();
      const categoryId = Number(item);
      if (!Number.isInteger(categoryId) || categoryId <= 0) {
        throw new Error('catsInfo has a type that is not an id');
      }
      current = { categoryId, any: false };
    }
  }
  closeCategory();
  return out;
}

/**
 * Shared stock from an old form. The form shows the same shared number in
 * every type, so per size:
 *   - nothing changed (every type still shows today's stock): keep it;
 *   - the types that changed all say the same new number: that number;
 *   - they say different new numbers: a conflict - the admin must enter
 *     one number, because the types no longer have stock of their own.
 * `current` is today's stock per size (null/missing for a new product or
 * a new size: then every type must say the same number).
 */
export function stockFromLegacyForm(
  entries: LegacyFormEntry[],
  current: Map<number | null, number> | null,
): LegacyFormResult {
  const seen = new Set<string>();
  const offered: { categoryId: number; sizeId: number | null }[] = [];
  for (const e of entries) {
    const key = `${e.categoryId}:${e.sizeId ?? '-'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    offered.push({ categoryId: e.categoryId, sizeId: e.sizeId });
  }

  const source = stockRowsOf(entries, (e) => e.sizeId, (e) => e.quantity);
  const bySize = new Map<number | null, number[]>();
  for (const e of source) {
    const list = bySize.get(e.sizeId) || [];
    list.push(e.quantity);
    bySize.set(e.sizeId, list);
  }

  const stock = new Map<number | null, number>();
  const conflicts: { sizeId: number | null; values: number[] }[] = [];
  for (const [sizeId, values] of [...bySize.entries()].sort((a, b) =>
    sizeOrder(a[0], b[0]),
  )) {
    const now = current?.has(sizeId) ? current.get(sizeId) : undefined;
    const changed =
      now === undefined ? values : values.filter((v) => v !== now);
    const distinct = [...new Set(changed)];
    if (distinct.length === 0) stock.set(sizeId, toStock(now));
    else if (distinct.length === 1) stock.set(sizeId, toStock(distinct[0]));
    else conflicts.push({ sizeId, values: distinct.sort((a, b) => a - b) });
  }
  return { offered, stock, conflicts };
}

/* ------------------------------------------------------------------ */
/* Bringing a product's variants in line with what an admin saved.     */
/* ------------------------------------------------------------------ */

export interface ExistingVariant {
  id: number;
  productColorId: number;
  sizeId: number | null;
  stock: number;
  retired: boolean;
  priceOverride: number | null;
}

export interface WantedVariant {
  productColorId: number;
  sizeId: number | null;
  // absolute stock to set; undefined = leave the stock as it is
  stock?: number;
  // stock the admin's form showed when it was loaded: if given, the change
  // is applied relative to it (an order placed meanwhile isn't undone)
  stockBefore?: number;
  priceOverride: number | null;
}

export type VariantChange =
  | {
      kind: 'create';
      productColorId: number;
      sizeId: number | null;
      stock: number;
      priceOverride: number | null;
    }
  | {
      kind: 'update';
      id: number;
      // absolute, or relative when `relative`
      stock?: number;
      relative?: boolean;
      revive: boolean;
      priceOverride: number | null;
    }
  | { kind: 'retire'; id: number };

/**
 * Create, update, revive or retire variants so the product sells exactly
 * the wanted (colour, size) pairs. A variant that is no longer wanted is
 * RETIRED, never deleted: order lines point at it. Stock of a retired
 * variant is set to 0 so no total ever counts it.
 */
export function planVariantChanges(
  existing: ExistingVariant[],
  wanted: WantedVariant[],
): VariantChange[] {
  const key = (c: number, s: number | null) => `${c}:${s ?? '-'}`;
  const have = new Map<string, ExistingVariant>();
  for (const v of [...existing].sort((a, b) => a.id - b.id)) {
    const k = key(v.productColorId, v.sizeId);
    if (!have.has(k)) have.set(k, v);
  }
  const changes: VariantChange[] = [];
  const keep = new Set<string>();
  for (const w of wanted) {
    const k = key(w.productColorId, w.sizeId);
    if (keep.has(k)) throw new Error(`The same colour and size is listed twice.`);
    keep.add(k);
    const v = have.get(k);
    const price = w.priceOverride ?? null;
    if (!v) {
      changes.push({
        kind: 'create',
        productColorId: w.productColorId,
        sizeId: w.sizeId,
        stock: toStock(w.stock),
        priceOverride: price,
      });
      continue;
    }
    let stock: number | undefined;
    let relative = false;
    if (w.stock !== undefined) {
      if (w.stockBefore !== undefined && !v.retired) {
        const delta = toStock(w.stock) - toStock(w.stockBefore);
        if (delta !== 0) {
          stock = delta;
          relative = true;
        }
      } else if (toStock(w.stock) !== toStock(v.stock)) {
        stock = toStock(w.stock);
      }
    }
    const priceChanged = (v.priceOverride ?? null) !== price;
    if (stock !== undefined || v.retired || priceChanged) {
      changes.push({
        kind: 'update',
        id: v.id,
        ...(stock !== undefined ? { stock, relative } : {}),
        revive: v.retired,
        priceOverride: price,
      });
    }
  }
  for (const [k, v] of have) {
    if (!keep.has(k) && (!v.retired || v.stock !== 0)) {
      changes.push({ kind: 'retire', id: v.id });
    }
  }
  // duplicates beyond the first per key: retire them too
  const firstIds = new Set([...have.values()].map((v) => v.id));
  for (const v of existing) {
    if (!firstIds.has(v.id) && (!v.retired || v.stock !== 0)) {
      changes.push({ kind: 'retire', id: v.id });
    }
  }
  return changes;
}

/** One unit's price before discount and VAT. */
export const basePriceOf = (
  sellingPrice: number,
  priceOverride: number | null | undefined,
): number =>
  priceOverride === null || priceOverride === undefined
    ? Number(sellingPrice) || 0
    : Number(priceOverride);
