/* Read-only checks for the product-variants rollout (docs/PRODUCT_VARIANTS.md).
 *
 * Plain SQL, no TypeORM, so the same code runs:
 *   - from scripts/variants-check.ts against production, BEFORE deploying
 *     phase 2 (previewMigration: exactly what the start-up migration will
 *     do, computed with the same planner) and AFTER (checkVariants);
 *   - from test/variants.e2e-spec.ts.
 *
 * Nothing here writes. The script additionally opens a READ ONLY
 * transaction.
 */
import {
  DifferingSize,
  planProductMigration,
} from './variant-stock.plan';
import { staleProductSummaries } from './product-summary';

export type Query = (sql: string, params?: any[]) => Promise<any[]>;

const n = (v: any) => Number(v ?? 0);

export interface DataShape {
  products: number;
  stockRows: number;
  productsWithoutStockRows: number;
  productsWithoutColor: number;
  productsInSeveralCategories: number;
  rowsWithoutSize: number;
  rowsWithoutCategory: number;
  rowsWithoutProduct: number;
  rowsWithZeroStock: number;
  rowsWithNegativeStock: number;
}

export async function checkDataShape(q: Query): Promise<DataShape> {
  const [c] = await q(`
    SELECT
      (SELECT count(*) FROM product) AS products,
      (SELECT count(*) FROM product_size_category) AS "stockRows",
      (SELECT count(*) FROM product p WHERE NOT EXISTS
         (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)) AS "productsWithoutStockRows",
      (SELECT count(*) FROM product WHERE "colorId" IS NULL) AS "productsWithoutColor",
      (SELECT count(*) FROM (SELECT "productId" FROM product_size_category
         GROUP BY "productId" HAVING count(DISTINCT "categoryId") > 1) t) AS "productsInSeveralCategories",
      (SELECT count(*) FROM product_size_category WHERE "sizeId" IS NULL) AS "rowsWithoutSize",
      (SELECT count(*) FROM product_size_category WHERE "categoryId" IS NULL) AS "rowsWithoutCategory",
      (SELECT count(*) FROM product_size_category WHERE "productId" IS NULL) AS "rowsWithoutProduct",
      (SELECT count(*) FROM product_size_category WHERE quantity = 0) AS "rowsWithZeroStock",
      (SELECT count(*) FROM product_size_category WHERE quantity < 0) AS "rowsWithNegativeStock"
  `);
  return {
    products: n(c.products),
    stockRows: n(c.stockRows),
    productsWithoutStockRows: n(c.productsWithoutStockRows),
    productsWithoutColor: n(c.productsWithoutColor),
    productsInSeveralCategories: n(c.productsInSeveralCategories),
    rowsWithoutSize: n(c.rowsWithoutSize),
    rowsWithoutCategory: n(c.rowsWithoutCategory),
    rowsWithoutProduct: n(c.rowsWithoutProduct),
    rowsWithZeroStock: n(c.rowsWithZeroStock),
    rowsWithNegativeStock: n(c.rowsWithNegativeStock),
  };
}

/* ------------------------------------------------------------------ */
/* Before deploying phase 2                                            */
/* ------------------------------------------------------------------ */

export interface DifferingLine {
  productId: number;
  product: string;
  size: string;
  // e.g. "Half Sleeve, Adults (Men)=6; Half Sleeve, Adults (Women)=3"
  copies: string;
  newStock: number;
}

export interface MigrationPreview {
  // false: phase 2 already ran (no stock rows left to convert)
  needed: boolean;
  productsToMigrate: number;
  variantsToCreate: number;
  stockUnitsToday: number; // sum over every old stock row (counts copies)
  stockUnitsAfter: number; // sum over the new shared variants
  differingSizes: DifferingLine[];
  productsBecomingSoldOut: { productId: number; product: string }[];
  openCartLines: number;
  openCartLinesMatched: number;
  orderLinesWithStockTaken: number;
  orderLinesWithStockTakenMatched: number;
}

/**
 * What the phase-2 start-up migration WILL do, computed read-only with the
 * same planner (planProductMigration) on today's data. Works on the
 * phase-1 schema (before deploying) and the phase-2 schema.
 */
export async function previewMigration(q: Query): Promise<MigrationPreview> {
  const [cols] = await q(`
    SELECT
      EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'product_variant' AND column_name = 'retired') AS phase2,
      to_regclass('public.product_variant') IS NOT NULL AS variants`);
  // Same condition as NEEDS_MIGRATION in variant-stock.service.ts. Before
  // phase 2 every variant is a phase-1 row, so it's every product with rows.
  const todoSql = cols.phase2
    ? `SELECT p.id, p.name, p."ifStock" FROM product p
        WHERE EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)
          AND NOT EXISTS (SELECT 1 FROM product_variant v
                           WHERE v."productId" = p.id AND v."categoryId" IS NULL)
        ORDER BY p.id`
    : `SELECT p.id, p.name, p."ifStock" FROM product p
        WHERE EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)
        ORDER BY p.id`;
  const todo = await q(todoSql);
  const ids = todo.map((p) => n(p.id));
  const preview: MigrationPreview = {
    needed: ids.length > 0,
    productsToMigrate: ids.length,
    variantsToCreate: 0,
    stockUnitsToday: 0,
    stockUnitsAfter: 0,
    differingSizes: [],
    productsBecomingSoldOut: [],
    openCartLines: 0,
    openCartLinesMatched: 0,
    orderLinesWithStockTaken: 0,
    orderLinesWithStockTakenMatched: 0,
  };
  if (!ids.length) return preview;

  const rows = await q(
    `SELECT s.id, s."productId", s."categoryId", s."sizeId", s.quantity,
            sz.name AS "sizeName",
            ssc.name || ', ' || coalesce(c.name, '?') ||
              CASE WHEN c."isGenderVaried" THEN CASE WHEN c."isForMen" THEN ' (Men)' ELSE ' (Women)' END ELSE '' END AS "typeName"
       FROM product_size_category s
       LEFT JOIN size sz ON sz.id = s."sizeId"
       LEFT JOIN "sub-sub-category" ssc ON ssc.id = s."categoryId"
       LEFT JOIN "sub-category" sc ON sc.id = ssc."categoryId"
       LEFT JOIN category c ON c.id = sc."categoryId"
      WHERE s."productId" = ANY($1::int[])
      ORDER BY s."productId", s.id`,
    [ids],
  );
  const byProduct = new Map<number, any[]>();
  for (const r of rows) {
    const list = byProduct.get(n(r.productId)) || [];
    list.push(r);
    byProduct.set(n(r.productId), list);
  }
  // sizes each product will sell after migrating: productId -> size names
  const sellable = new Map<number, Set<string | null>>();

  for (const p of todo) {
    const productId = n(p.id);
    const list = byProduct.get(productId) || [];
    const plan = planProductMigration(
      list.map((r) => ({
        id: n(r.id),
        categoryId: r.categoryId == null ? null : n(r.categoryId),
        sizeId: r.sizeId == null ? null : n(r.sizeId),
        quantity: n(r.quantity),
      })),
    );
    preview.variantsToCreate += plan.variants.length;
    const before = list.reduce((s, r) => s + n(r.quantity), 0);
    const after = plan.variants.reduce((s, v) => s + v.stock, 0);
    preview.stockUnitsToday += before;
    preview.stockUnitsAfter += after;
    if (p.ifStock && after === 0) {
      preview.productsBecomingSoldOut.push({ productId, product: p.name });
    }
    const names = new Map<number | null, string | null>();
    for (const r of list) {
      names.set(r.sizeId == null ? null : n(r.sizeId), r.sizeName ?? null);
    }
    sellable.set(
      productId,
      new Set(plan.variants.map((v) => names.get(v.sizeId) ?? null)),
    );
    for (const d of plan.differing as DifferingSize[]) {
      const copies = list
        .filter((r) => (r.sizeId == null ? null : n(r.sizeId)) === d.sizeId)
        .map((r) => `${r.typeName ?? 'no type'}=${n(r.quantity)}`)
        .join('; ');
      preview.differingSizes.push({
        productId,
        product: p.name,
        size: names.get(d.sizeId) ?? '(no size)',
        copies,
        newStock: d.stock,
      });
    }
  }

  // Lines the migration links to a variant (product + size name match).
  const lines = await q(
    `SELECT id, "productId", size, "isBought", "stockTakenQuantity"
       FROM cart WHERE "productId" = ANY($1::int[])`,
    [ids],
  );
  for (const l of lines) {
    const sizes = sellable.get(n(l.productId));
    const name =
      l.size === null || l.size === undefined || String(l.size).trim() === ''
        ? null
        : String(l.size).trim();
    const matched = !!sizes && sizes.has(name);
    if (!l.isBought) {
      preview.openCartLines += 1;
      if (matched) preview.openCartLinesMatched += 1;
    } else if (l.stockTakenQuantity !== null && l.stockTakenQuantity !== undefined) {
      preview.orderLinesWithStockTaken += 1;
      if (matched) preview.orderLinesWithStockTakenMatched += 1;
    }
  }
  return preview;
}

/* ------------------------------------------------------------------ */
/* After deploying phase 2                                             */
/* ------------------------------------------------------------------ */

export interface VariantReport {
  phase2Schema: boolean;
  variants: number;
  retiredVariants: number;
  colours: number;
  // must all be empty:
  phase1RowsLeft: number;
  productsWithoutColour: number[];
  duplicateVariants: { productColorId: number; sizeId: number | null; rows: number }[];
  // old row quantity != the shared stock of its size
  stockRowMismatch: { stockRowId: number; productId: number; quantity: number; shared: number }[];
  // product.color != its first colour
  productColourMismatch: number[];
  // listed in a size it has no sellable variant for (can't be ordered)
  sizesWithoutVariant: { productId: number; sizeId: number | null }[];
  // product.colourCount / priceFrom / priceTo (for product cards) out of date
  productSummaryMismatch: number[];
  negativeStock: number;
  // information, not errors:
  openLinesWithoutVariant: number;
  ok: boolean;
}

export async function checkVariants(q: Query): Promise<VariantReport> {
  const [s] = await q(`
    SELECT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'product_variant' AND column_name = 'retired') AS phase2`);
  const empty: VariantReport = {
    phase2Schema: false,
    variants: 0,
    retiredVariants: 0,
    colours: 0,
    phase1RowsLeft: 0,
    productsWithoutColour: [],
    duplicateVariants: [],
    stockRowMismatch: [],
    productColourMismatch: [],
    sizesWithoutVariant: [],
    productSummaryMismatch: [],
    negativeStock: 0,
    openLinesWithoutVariant: 0,
    ok: false,
  };
  if (!s?.phase2) return empty;
  const [hasSummary] = await q(`
    SELECT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'product' AND column_name = 'colourIds') AS yes`);

  const [c] = await q(`
    SELECT
      (SELECT count(*) FROM product_variant WHERE "categoryId" IS NULL) AS variants,
      (SELECT count(*) FROM product_variant WHERE "categoryId" IS NULL AND retired) AS retired,
      (SELECT count(*) FROM product_color) AS colours,
      (SELECT count(*) FROM product_variant WHERE "categoryId" IS NOT NULL) AS phase1,
      (SELECT count(*) FROM product_variant WHERE stock < 0) AS negative,
      (SELECT count(*) FROM cart WHERE NOT "isBought" AND "productId" IS NOT NULL
                                  AND "variantId" IS NULL) AS "openNoVariant"`);
  const noColour = await q(`
    SELECT p.id FROM product p
     WHERE NOT EXISTS (SELECT 1 FROM product_color pc WHERE pc."productId" = p.id)
     ORDER BY 1`);
  const dupes = await q(`
    SELECT "productColorId", "sizeId", count(*) AS rows FROM product_variant
     WHERE "categoryId" IS NULL
     GROUP BY 1, 2 HAVING count(*) > 1 ORDER BY 1`);
  const mismatch = await q(`
    SELECT s.id, s."productId", s.quantity,
           COALESCE((SELECT SUM(v.stock) FROM product_variant v
                      WHERE v."productId" = s."productId" AND v."categoryId" IS NULL
                        AND NOT v.retired
                        AND v."sizeId" IS NOT DISTINCT FROM s."sizeId"), 0) AS shared
      FROM product_size_category s
     WHERE s.quantity <> COALESCE((SELECT SUM(v.stock) FROM product_variant v
                      WHERE v."productId" = s."productId" AND v."categoryId" IS NULL
                        AND NOT v.retired
                        AND v."sizeId" IS NOT DISTINCT FROM s."sizeId"), 0)
     ORDER BY 1`);
  const colourMismatch = await q(`
    SELECT p.id FROM product p
      JOIN LATERAL (SELECT pc."colorId" FROM product_color pc
                     WHERE pc."productId" = p.id AND NOT pc.retired
                     ORDER BY pc."sortOrder", pc.id LIMIT 1) f ON true
     WHERE f."colorId" IS DISTINCT FROM p."colorId"
     ORDER BY 1`);
  // A size-less listing row next to sized ones is only a listing.
  const missing = await q(`
    SELECT DISTINCT s."productId", s."sizeId" FROM product_size_category s
     WHERE NOT EXISTS (SELECT 1 FROM product_variant v
                        WHERE v."productId" = s."productId" AND v."categoryId" IS NULL
                          AND NOT v.retired
                          AND v."sizeId" IS NOT DISTINCT FROM s."sizeId")
       AND NOT (s."sizeId" IS NULL AND EXISTS (
             SELECT 1 FROM product_size_category o
              WHERE o."productId" = s."productId" AND o."sizeId" IS NOT NULL))
     ORDER BY 1, 2`);
  // Same rules as refreshProductSummaries (product-summary.ts).
  const summary = hasSummary?.yes
    ? (await staleProductSummaries(q)).map((id) => ({ id }))
    : [];

  const report: VariantReport = {
    phase2Schema: true,
    variants: n(c.variants),
    retiredVariants: n(c.retired),
    colours: n(c.colours),
    phase1RowsLeft: n(c.phase1),
    productsWithoutColour: noColour.map((r) => n(r.id)),
    duplicateVariants: dupes.map((r) => ({
      productColorId: n(r.productColorId),
      sizeId: r.sizeId == null ? null : n(r.sizeId),
      rows: n(r.rows),
    })),
    stockRowMismatch: mismatch.map((r) => ({
      stockRowId: n(r.id),
      productId: n(r.productId),
      quantity: n(r.quantity),
      shared: n(r.shared),
    })),
    productColourMismatch: colourMismatch.map((r) => n(r.id)),
    sizesWithoutVariant: missing.map((r) => ({
      productId: n(r.productId),
      sizeId: r.sizeId == null ? null : n(r.sizeId),
    })),
    productSummaryMismatch: summary.map((r) => n(r.id)),
    negativeStock: n(c.negative),
    openLinesWithoutVariant: n(c.openNoVariant),
    ok: false,
  };
  report.ok =
    report.phase1RowsLeft === 0 &&
    report.productsWithoutColour.length === 0 &&
    report.duplicateVariants.length === 0 &&
    report.stockRowMismatch.length === 0 &&
    report.productColourMismatch.length === 0 &&
    report.sizesWithoutVariant.length === 0 &&
    report.productSummaryMismatch.length === 0 &&
    report.negativeStock === 0;
  return report;
}
