import { EntityManager } from 'typeorm';
import { updateReturning } from './sql';

/* The product row's summary of its variants, for product lists (which
 * don't load the variants; docs/PRODUCT_VARIANTS.md):
 *
 *   colourCount  colours it is sold in (>= 1); cards send several to the
 *                product page instead of "Quick add"
 *   colourIds    those colours (colors.id), for the shop's colour filter
 *   priceFrom    lowest / highest base price over its sizes (before
 *   priceTo      discount and VAT), only when some size has its own price;
 *                NULL = every size costs sellingPrice
 *   typeDiscounts the discounts (above 0) of the product types it is listed
 *                in, [{ typeId, percent, startsAt, endsAt }] with UTC ISO
 *                times (docs/DISCOUNTS.md); every page and checkout read the
 *                type discounts from here
 *
 * Only live colours and sizes count (retired ones are kept for old orders).
 * checkVariants (variant-check.ts) uses the same rules.
 */

// A timestamptz as UTC ISO text ("2026-12-12T04:00:00.000Z"), NULL stays
// NULL: the same text whatever the session time zone, so the copy only
// changes when the time does.
const utcIso = (col: string) =>
  `CASE WHEN ${col} IS NULL THEN NULL ELSE to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`;

// The wanted values for product p (used in the UPDATE and by the check).
export const SUMMARY_SELECT = `
  GREATEST(1, (SELECT count(*) FROM product_color pc
                WHERE pc."productId" = p.id AND NOT pc.retired))::int AS "colourCount",
  COALESCE((SELECT array_agg(DISTINCT pc."colorId" ORDER BY pc."colorId")
              FROM product_color pc
             WHERE pc."productId" = p.id AND NOT pc.retired
               AND pc."colorId" IS NOT NULL), '{}')::int[] AS "colourIds",
  CASE WHEN EXISTS (SELECT 1 FROM product_variant v
                     WHERE v."productId" = p.id AND NOT v.retired
                       AND v."categoryId" IS NULL AND v."priceOverride" IS NOT NULL)
       THEN (SELECT MIN(COALESCE(v."priceOverride", p."sellingPrice")) FROM product_variant v
              WHERE v."productId" = p.id AND NOT v.retired AND v."categoryId" IS NULL) END
    ::int AS "priceFrom",
  CASE WHEN EXISTS (SELECT 1 FROM product_variant v
                     WHERE v."productId" = p.id AND NOT v.retired
                       AND v."categoryId" IS NULL AND v."priceOverride" IS NOT NULL)
       THEN (SELECT MAX(COALESCE(v."priceOverride", p."sellingPrice")) FROM product_variant v
              WHERE v."productId" = p.id AND NOT v.retired AND v."categoryId" IS NULL) END
    ::int AS "priceTo",
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
                     'typeId', t.id,
                     'percent', t."discountPercentage",
                     'startsAt', ${utcIso('t."discountStartsAt"')},
                     'endsAt', ${utcIso('t."discountEndsAt"')}) ORDER BY t.id)
              FROM "sub-sub-category" t
             WHERE t."discountPercentage" > 0
               AND EXISTS (SELECT 1 FROM product_size_category psc
                            WHERE psc."productId" = p.id AND psc."categoryId" = t.id)),
           '[]'::jsonb) AS "typeDiscounts"`;

const DIFFERS = `
  p."colourCount" IS DISTINCT FROM w."colourCount"
  OR p."colourIds" IS DISTINCT FROM w."colourIds"
  OR p."priceFrom" IS DISTINCT FROM w."priceFrom"
  OR p."priceTo" IS DISTINCT FROM w."priceTo"
  OR p."typeDiscounts" IS DISTINCT FROM w."typeDiscounts"`;

/**
 * Bring the summary of these products (null = every product) up to date.
 * Writes only rows that differ, so it is cheap to run at every boot.
 * Writes the product row: call at the END of a transaction that changed
 * colours, size prices or the selling price (lock order as everywhere).
 * Returns the ids it changed.
 */
export async function refreshProductSummaries(
  m: EntityManager,
  productIds: number[] | null,
): Promise<number[]> {
  const ids =
    productIds === null
      ? null
      : [...new Set(productIds.map(Number))].filter(Number.isInteger);
  if (ids !== null && ids.length === 0) return [];
  const rows = await updateReturning(
    m,
    `WITH w AS (
       SELECT p.id, ${SUMMARY_SELECT}
         FROM product p
        ${ids === null ? '' : 'WHERE p.id = ANY($1::int[])'}
     )
     UPDATE product p SET
       "colourCount" = w."colourCount",
       "colourIds" = w."colourIds",
       "priceFrom" = w."priceFrom",
       "priceTo" = w."priceTo",
       "typeDiscounts" = w."typeDiscounts"
       FROM w
      WHERE p.id = w.id AND (${DIFFERS})
     RETURNING p.id`,
    ids === null ? [] : [ids],
  );
  return rows.map((r) => Number(r.id));
}

/** Products whose summary is out of date (for checkVariants). */
export async function staleProductSummaries(
  q: (sql: string, params?: any[]) => Promise<any[]>,
): Promise<number[]> {
  const rows = await q(
    `SELECT p.id FROM product p
       CROSS JOIN LATERAL (SELECT ${SUMMARY_SELECT}) w
      WHERE ${DIFFERS}
      ORDER BY 1`,
  );
  return rows.map((r) => Number(r.id));
}
