/* Pure planning logic for mirroring product_size_category (psc) rows into
 * product_color + product_variant. No database access here, so every edge
 * case is unit tested in variant-sync.plan.spec.ts.
 *
 * Phase 1 rules (docs/PRODUCT_VARIANTS.md):
 *   - a product has exactly ONE product_color, carrying product.color
 *     (or NULL when the product has no colour);
 *   - one variant per distinct (category, size) psc key, stock = psc quantity;
 *   - variants whose key no longer exists in psc are deleted (nothing
 *     references variants in phase 1, so deleting is safe and keeps the
 *     mirror exact, including for later size/category deletes);
 *   - priceOverride and sku are never touched.
 */

export interface PscRow {
  id: number;
  categoryId: number | null;
  sizeId: number | null;
  quantity: number;
}

export interface ProductColorRow {
  id: number;
  colorId: number | null;
}

export interface VariantRow {
  id: number;
  productColorId: number;
  categoryId: number | null;
  sizeId: number | null;
  stock: number;
}

export interface ProductSnapshot {
  productId: number;
  colorId: number | null;
  pscs: PscRow[];
  productColors: ProductColorRow[];
  variants: VariantRow[];
}

export type ColorOp =
  | { kind: 'createColor'; colorId: number | null }
  | { kind: 'updateColor'; productColorId: number; colorId: number | null }
  | { kind: 'deleteColor'; productColorId: number };

export type VariantOp =
  // productColorId undefined = the colour created by this same plan.
  | {
      kind: 'createVariant';
      productColorId: number | undefined;
      categoryId: number | null;
      sizeId: number | null;
      stock: number;
    }
  | { kind: 'updateStock'; variantId: number; stock: number }
  | { kind: 'deleteVariant'; variantId: number };

export interface SyncPlan {
  productId: number;
  colorOps: ColorOp[];
  variantOps: VariantOp[];
  // psc rows sharing a (category, size) key. The legacy code reads one of
  // them arbitrarily (findOne without ORDER BY); the mirror uses the lowest
  // id. Reported so an admin can clean them up - never silently merged.
  duplicatePscKeys: string[];
}

export const variantKey = (categoryId: number | null, sizeId: number | null) =>
  `${categoryId ?? '-'}:${sizeId ?? '-'}`;

const toInt = (n: unknown) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.trunc(v) : 0;
};

export function planVariantSync(s: ProductSnapshot): SyncPlan {
  const colorOps: ColorOp[] = [];
  const variantOps: VariantOp[] = [];

  // ---- colour: keep the lowest-id row, point it at product.color ----------
  const colors = [...s.productColors].sort((a, b) => a.id - b.id);
  const keep = colors[0];
  for (const extra of colors.slice(1)) {
    // Phase 1 never creates a second colour; if one exists it is drift.
    // Deleting it cascades to its variants, which is what we want.
    colorOps.push({ kind: 'deleteColor', productColorId: extra.id });
  }
  let keptColorId: number | undefined;
  if (!keep) {
    colorOps.push({ kind: 'createColor', colorId: s.colorId });
    keptColorId = undefined;
  } else {
    keptColorId = keep.id;
    if (keep.colorId !== s.colorId) {
      colorOps.push({
        kind: 'updateColor',
        productColorId: keep.id,
        colorId: s.colorId,
      });
    }
  }

  // ---- desired variants: one per psc key, lowest psc id wins --------------
  const desired = new Map<string, PscRow>();
  const dupes = new Set<string>();
  for (const p of [...s.pscs].sort((a, b) => a.id - b.id)) {
    const key = variantKey(p.categoryId, p.sizeId);
    if (desired.has(key)) {
      dupes.add(key);
      continue;
    }
    desired.set(key, p);
  }

  // ---- existing variants of the kept colour; others die with their colour --
  const existing = new Map<string, VariantRow>();
  for (const v of [...s.variants].sort((a, b) => a.id - b.id)) {
    if (keptColorId === undefined || v.productColorId !== keptColorId) {
      // Belongs to a colour being deleted, or orphaned from a colour that no
      // longer exists: remove explicitly so the plan never relies on order.
      variantOps.push({ kind: 'deleteVariant', variantId: v.id });
      continue;
    }
    const key = variantKey(v.categoryId, v.sizeId);
    if (existing.has(key)) {
      variantOps.push({ kind: 'deleteVariant', variantId: v.id });
      continue;
    }
    existing.set(key, v);
  }

  for (const [key, v] of existing) {
    if (!desired.has(key)) {
      variantOps.push({ kind: 'deleteVariant', variantId: v.id });
    }
  }

  for (const [key, p] of desired) {
    const stock = toInt(p.quantity);
    const v = existing.get(key);
    if (!v) {
      variantOps.push({
        kind: 'createVariant',
        productColorId: keptColorId,
        categoryId: p.categoryId,
        sizeId: p.sizeId,
        stock,
      });
    } else if (toInt(v.stock) !== stock) {
      variantOps.push({ kind: 'updateStock', variantId: v.id, stock });
    }
  }

  return {
    productId: s.productId,
    colorOps,
    variantOps,
    duplicatePscKeys: [...dupes].sort(),
  };
}

export const isNoop = (p: SyncPlan) =>
  p.colorOps.length === 0 && p.variantOps.length === 0;
