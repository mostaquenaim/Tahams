/* Read-only checks for the product-variants rollout (docs/PRODUCT_VARIANTS.md).
 *
 * Plain SQL, no TypeORM, so the same code runs:
 *   - from scripts/variants-check.ts against production, BEFORE deploying
 *     (the variant tables don't exist yet: data-shape report only) and
 *     AFTER deploying (also verifies the mirror is exact);
 *   - from test/variants.e2e-spec.ts.
 *
 * It never writes. The script additionally opens a READ ONLY transaction.
 */

export type Query = (sql: string, params?: any[]) => Promise<any[]>;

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
  duplicateKeys: {
    productId: number;
    categoryId: number | null;
    sizeId: number | null;
    rows: number;
  }[];
}

export interface MirrorReport {
  variantTablesExist: boolean;
  variantRows: number;
  colorRows: number;
  // stock row (lowest id per key) with no variant
  missing: {
    productId: number;
    categoryId: number | null;
    sizeId: number | null;
  }[];
  // variant with no stock row
  extra: { variantId: number; productId: number }[];
  stockMismatch: {
    variantId: number;
    productId: number;
    stock: number;
    quantity: number;
  }[];
  // products whose colour rows != exactly one row carrying product.color
  colorMismatch: { productId: number; colorRows: number }[];
  ok: boolean;
}

const n = (v: any) => Number(v ?? 0);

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
  const dupes = await q(`
    SELECT "productId", "categoryId", "sizeId", count(*) AS rows
    FROM product_size_category
    WHERE "productId" IS NOT NULL
    GROUP BY "productId", "categoryId", "sizeId"
    HAVING count(*) > 1
    ORDER BY "productId"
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
    duplicateKeys: dupes.map((d) => ({
      productId: n(d.productId),
      categoryId: d.categoryId == null ? null : n(d.categoryId),
      sizeId: d.sizeId == null ? null : n(d.sizeId),
      rows: n(d.rows),
    })),
  };
}

export async function checkMirror(q: Query): Promise<MirrorReport> {
  const [t] = await q(
    `SELECT to_regclass('public.product_variant') IS NOT NULL AND
            to_regclass('public.product_color') IS NOT NULL AS exists`,
  );
  const empty: MirrorReport = {
    variantTablesExist: false,
    variantRows: 0,
    colorRows: 0,
    missing: [],
    extra: [],
    stockMismatch: [],
    colorMismatch: [],
    ok: false,
  };
  if (!t?.exists) return empty;

  // The row the mirror copies: lowest id per (product, category, size),
  // exactly like planVariantSync.
  const PSC = `
    SELECT DISTINCT ON ("productId", "categoryId", "sizeId")
      id, "productId", "categoryId", "sizeId", quantity
    FROM product_size_category
    WHERE "productId" IS NOT NULL
    ORDER BY "productId", "categoryId", "sizeId", id`;

  const [counts] = await q(
    `SELECT (SELECT count(*) FROM product_variant) AS v, (SELECT count(*) FROM product_color) AS c`,
  );
  const missing = await q(`
    SELECT s."productId", s."categoryId", s."sizeId" FROM (${PSC}) s
    WHERE NOT EXISTS (
      SELECT 1 FROM product_variant v
      WHERE v."productId" = s."productId"
        AND v."categoryId" IS NOT DISTINCT FROM s."categoryId"
        AND v."sizeId" IS NOT DISTINCT FROM s."sizeId")
    ORDER BY 1`);
  const extra = await q(`
    SELECT v.id AS "variantId", v."productId" FROM product_variant v
    WHERE NOT EXISTS (
      SELECT 1 FROM product_size_category s
      WHERE s."productId" = v."productId"
        AND s."categoryId" IS NOT DISTINCT FROM v."categoryId"
        AND s."sizeId" IS NOT DISTINCT FROM v."sizeId")
    ORDER BY 1`);
  const stockMismatch = await q(`
    SELECT v.id AS "variantId", v."productId", v.stock, s.quantity
    FROM product_variant v JOIN (${PSC}) s
      ON s."productId" = v."productId"
     AND s."categoryId" IS NOT DISTINCT FROM v."categoryId"
     AND s."sizeId" IS NOT DISTINCT FROM v."sizeId"
    WHERE v.stock <> s.quantity
    ORDER BY 1`);
  const colorMismatch = await q(`
    SELECT p.id AS "productId", count(pc.id) AS "colorRows"
    FROM product p LEFT JOIN product_color pc ON pc."productId" = p.id
    GROUP BY p.id, p."colorId"
    HAVING count(pc.id) <> 1
        OR bool_or(pc."colorId" IS DISTINCT FROM p."colorId")
    ORDER BY 1`);

  const report: MirrorReport = {
    variantTablesExist: true,
    variantRows: n(counts.v),
    colorRows: n(counts.c),
    missing: missing.map((r) => ({
      productId: n(r.productId),
      categoryId: r.categoryId == null ? null : n(r.categoryId),
      sizeId: r.sizeId == null ? null : n(r.sizeId),
    })),
    extra: extra.map((r) => ({
      variantId: n(r.variantId),
      productId: n(r.productId),
    })),
    stockMismatch: stockMismatch.map((r) => ({
      variantId: n(r.variantId),
      productId: n(r.productId),
      stock: n(r.stock),
      quantity: n(r.quantity),
    })),
    colorMismatch: colorMismatch.map((r) => ({
      productId: n(r.productId),
      colorRows: n(r.colorRows),
    })),
    ok: false,
  };
  report.ok =
    !report.missing.length &&
    !report.extra.length &&
    !report.stockMismatch.length &&
    !report.colorMismatch.length;
  return report;
}
