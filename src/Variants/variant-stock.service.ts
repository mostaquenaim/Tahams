import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import {
  DifferingSize,
  planProductMigration,
} from './variant-stock.plan';
import { normalizeSizeName } from 'src/Admin/stock';

// pg_advisory_xact_lock keys (two ints): namespace + id. 74201 was phase 1's
// per-product sync lock; 74202 is the start-up migration; 74203 + product id
// converts one product on demand (ensureShared).
const MIGRATION_LOCK: [number, number] = [74202, 1];
const ENSURE_LOCK_NS = 74203;

// A product whose stock is still only in the old rows: it has old rows and
// no phase-2 variant (live or retired). Alias `p` = product.
const NEEDS_MIGRATION = `(
  EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)
  AND NOT EXISTS (SELECT 1 FROM product_variant v
                   WHERE v."productId" = p.id AND v."categoryId" IS NULL))`;

// Moved to ./sql (shared with product-summary.ts); re-exported for the
// existing imports.
import { updateReturning } from './sql';
import { refreshProductSummaries } from './product-summary';
export { updateReturning };

export interface VariantRow {
  id: number;
  productId: number;
  productColorId: number;
  sizeId: number | null;
  sizeName: string | null;
  stock: number;
  retired: boolean;
  priceOverride: number | null;
  colorId: number | null;
  colorName: string | null;
}

export interface MigrationResult {
  productsMigrated: number;
  colorsCreated: number;
  variantsCreated: number;
  differing: { productId: number; sizes: DifferingSize[] }[];
  linesLinked: number;
  stockRowsUpdated: number;
  productsNowSoldOut: number[];
  // product rows whose list summary (colours, price range) was refreshed
  summariesUpdated: number;
}

const VARIANT_SELECT = `
  SELECT v.id, v."productId", v."productColorId", v."sizeId", s.name AS "sizeName",
         v.stock, v.retired, v."priceOverride",
         pc."colorId", c.name AS "colorName"
    FROM product_variant v
    JOIN product_color pc ON pc.id = v."productColorId"
    LEFT JOIN size s ON s.id = v."sizeId"
    LEFT JOIN colors c ON c.id = pc."colorId"`;

const toRow = (r: any): VariantRow => ({
  id: Number(r.id),
  productId: Number(r.productId),
  productColorId: Number(r.productColorId),
  sizeId: r.sizeId == null ? null : Number(r.sizeId),
  sizeName: r.sizeName ?? null,
  stock: Number(r.stock) || 0,
  retired: !!r.retired,
  priceOverride: r.priceOverride == null ? null : Number(r.priceOverride),
  colorId: r.colorId == null ? null : Number(r.colorId),
  colorName: r.colorName ?? null,
});

/* Phase 2 of the product-variants rollout (docs/PRODUCT_VARIANTS.md).
 *
 * product_variant (product x colour x size) holds the stock. Every stock
 * change goes through the variant, then deriveStockRows() copies the totals
 * back into product_size_category.quantity, so code that still reads the
 * old rows (lists, filters, reports, the old storefront for its last few
 * minutes) sees the same shared number.
 *
 * At start-up, BEFORE the app takes requests, the one-time migration turns
 * phase-1 rows (one per type x size, a mirror of the old rows) into
 * phase-2 rows. It runs in one transaction: if anything fails nothing is
 * changed, `ready` stays false, and every stock-changing request answers
 * 503 instead of selling from half-migrated data. Deploying the previous
 * build is then a full rollback.
 */
@Injectable()
export class VariantStockService implements OnModuleInit {
  private readonly logger = new Logger('VariantStock');
  private ready = false;
  lastMigration: MigrationResult | null = null;

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async onModuleInit() {
    try {
      this.lastMigration = await this.migrate();
      this.ready = true;
    } catch (err) {
      this.ready = false;
      this.logger.error(
        `Variant migration FAILED, nothing was changed. Orders and stock changes are refused until this is fixed: ${(err as Error)?.message}`,
        (err as Error)?.stack,
      );
    }
  }

  get isReady() {
    return this.ready;
  }

  /** Call before any stock change. */
  assertReady() {
    if (!this.ready) {
      throw new HttpException(
        'Ordering is paused for a few minutes for maintenance. Please try again shortly.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  /* ------------------------------------------------------------------ */
  /* One-time migration                                                  */
  /* ------------------------------------------------------------------ */

  /** Idempotent: does nothing once every product is in the phase-2 shape. */
  async migrate(): Promise<MigrationResult> {
    return this.ds.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock($1, $2)', MIGRATION_LOCK);
      const result = await this.migrateIn(m);
      const changed =
        result.productsMigrated ||
        result.colorsCreated ||
        result.linesLinked ||
        result.stockRowsUpdated ||
        result.summariesUpdated;
      if (changed) {
        const differingSizes = result.differing.reduce(
          (n, d) => n + d.sizes.length,
          0,
        );
        this.logger.warn(
          `Variant migration: ${result.productsMigrated} products now share stock across their types ` +
            `(${result.variantsCreated} variants; ${differingSizes} sizes had different numbers per type and took the lowest), ` +
            `${result.colorsCreated} colour rows created, ${result.linesLinked} order/cart lines linked, ` +
            `${result.stockRowsUpdated} old stock rows updated to the shared number, ` +
            `${result.productsNowSoldOut.length} products now sold out, ` +
            `${result.summariesUpdated} product list summaries (colours, price range) refreshed.`,
        );
      } else {
        this.logger.log('Variant stock: data already in the phase-2 shape.');
      }
      return result;
    });
  }

  /** The migration's steps, inside the caller's transaction (also used by
   * the read-only preview, which rolls back). */
  async migrateIn(m: EntityManager): Promise<MigrationResult> {
    const result: MigrationResult = {
      productsMigrated: 0,
      colorsCreated: 0,
      variantsCreated: 0,
      differing: [],
      linesLinked: 0,
      stockRowsUpdated: 0,
      productsNowSoldOut: [],
      summariesUpdated: 0,
    };

    // 1. Phase-1 rows (one per type x size, category set) are only a copy
    //    of the old rows and nothing points at them (cart.variantId is new):
    //    they go. Phase-2 rows are never deleted here.
    await m.query(
      `DELETE FROM product_variant WHERE "categoryId" IS NOT NULL`,
    );

    // 2. Every product has at least one colour row.
    const created = await m.query(
      `INSERT INTO product_color ("productId", "colorId", "sortOrder")
       SELECT p.id, p."colorId", 0 FROM product p
        WHERE NOT EXISTS (SELECT 1 FROM product_color pc WHERE pc."productId" = p.id)
       RETURNING id`,
    );
    result.colorsCreated = created.length;

    // 3. Products whose stock is still only in the old rows.
    const todo = await m.query(
      `SELECT p.id FROM product p WHERE ${NEEDS_MIGRATION} ORDER BY p.id`,
    );
    await this.migrateProducts(
      m,
      todo.map((p) => Number(p.id)),
      result,
    );

    // 4. The product rows' summary for product lists (colour count and
    //    ids, price range): filled in for products saved before it existed.
    //    Only rows that differ are written, so a later boot changes nothing.
    result.summariesUpdated = (await refreshProductSummaries(m, null)).length;
    return result;
  }

  /**
   * Turn these products' old stock rows into shared variants (they must
   * have NO phase-2 variant yet, and a colour row). Inside the caller's
   * transaction.
   */
  private async migrateProducts(
    m: EntityManager,
    productIds: number[],
    result: MigrationResult,
  ) {
    const migratedIds: number[] = [];
    for (const productId of productIds) {
      const rows = await m.query(
        `SELECT id, "categoryId", "sizeId", quantity FROM product_size_category
          WHERE "productId" = $1 ORDER BY id`,
        [productId],
      );
      const plan = planProductMigration(
        rows.map((r) => ({
          id: Number(r.id),
          categoryId: r.categoryId == null ? null : Number(r.categoryId),
          sizeId: r.sizeId == null ? null : Number(r.sizeId),
          quantity: Number(r.quantity),
        })),
      );

      // The colour row the variants go on: the product's first colour,
      // carrying product.color.
      const [p] = await m.query(`SELECT "colorId" FROM product WHERE id = $1`, [
        productId,
      ]);
      const colors = await m.query(
        `SELECT id FROM product_color WHERE "productId" = $1 ORDER BY "sortOrder", id`,
        [productId],
      );
      let colorRowId: number;
      if (colors.length) {
        colorRowId = Number(colors[0].id);
        await m.query(
          `UPDATE product_color SET "colorId" = $1, retired = false, "updatedAt" = now()
            WHERE id = $2`,
          [p?.colorId ?? null, colorRowId],
        );
      } else {
        const [row] = await m.query(
          `INSERT INTO product_color ("productId", "colorId", "sortOrder") VALUES ($1, $2, 0) RETURNING id`,
          [productId, p?.colorId ?? null],
        );
        colorRowId = Number(row.id);
        result.colorsCreated += 1;
      }

      for (const v of plan.variants) {
        await m.query(
          `INSERT INTO product_variant ("productId", "productColorId", "sizeId", stock)
           VALUES ($1, $2, $3, $4)`,
          [productId, colorRowId, v.sizeId, v.stock],
        );
      }
      result.variantsCreated += plan.variants.length;
      if (plan.differing.length) {
        result.differing.push({ productId, sizes: plan.differing });
      }
      migratedIds.push(productId);
    }
    result.productsMigrated += migratedIds.length;

    if (migratedIds.length) {
      // 3. Link every line of those products to its variant: same match the
      //    old code made at checkout/cancel (product + size name; no size =
      //    the size-less variant), only when exactly one variant matches.
      const linked = await updateReturning(m,
        `WITH cand AS (
           SELECT c.id AS cart_id, v.id AS variant_id
             FROM cart c
             JOIN product_variant v ON v."productId" = c."productId"
                                   AND v."categoryId" IS NULL AND NOT v.retired
             LEFT JOIN size s ON s.id = v."sizeId"
            WHERE c."variantId" IS NULL
              AND c."productId" = ANY($1::int[])
              AND ((NULLIF(btrim(c.size), '') IS NULL AND v."sizeId" IS NULL)
                   OR s.name = btrim(c.size))
         ), one AS (
           SELECT cart_id, min(variant_id) AS variant_id FROM cand
            GROUP BY cart_id HAVING count(*) = 1
         )
         UPDATE cart SET "variantId" = one.variant_id
           FROM one WHERE cart.id = one.cart_id
         RETURNING cart.id`,
        [migratedIds],
      );
      result.linesLinked += linked.length;

      // 4. The old rows now show the shared number.
      result.stockRowsUpdated += await this.deriveStockRows(m, migratedIds);

      // 5. "In stock" off for products that are now sold out (taking the
      //    lowest copy can bring a size to 0). Never switched on here.
      const soldOut = await updateReturning(m,
        `UPDATE product p SET "ifStock" = false
          WHERE p.id = ANY($1::int[]) AND p."ifStock" = true
            AND NOT EXISTS (SELECT 1 FROM product_variant v
                             WHERE v."productId" = p.id AND NOT v.retired AND v.stock > 0)
          RETURNING p.id`,
        [migratedIds],
      );
      result.productsNowSoldOut.push(...soldOut.map((r) => Number(r.id)));
    }
  }

  /**
   * Make sure this product's stock is in variants before using it. Only
   * does something for a product whose stock is still only in the old rows
   * (e.g. one added straight into the database after start-up); then it is
   * converted exactly like the start-up migration. Inside the caller's
   * transaction; serialised per product.
   */
  async ensureShared(m: EntityManager, productId: number): Promise<void> {
    const id = Number(productId);
    if (!Number.isInteger(id)) return;
    // Outside a transaction (a plain repository manager), the lock and the
    // steps below would each commit on their own: run them in one.
    if (!m.queryRunner?.isTransactionActive) {
      return this.ds.transaction((t) => this.ensureShared(t, id));
    }
    const [quick] = await m.query(
      `SELECT 1 FROM product p WHERE p.id = $1 AND ${NEEDS_MIGRATION}`,
      [id],
    );
    if (!quick) return;
    await m.query('SELECT pg_advisory_xact_lock($1, $2)', [ENSURE_LOCK_NS, id]);
    // Fresh statement after the lock: sees a conversion that just committed.
    const [still] = await m.query(
      `SELECT 1 FROM product p WHERE p.id = $1 AND ${NEEDS_MIGRATION}`,
      [id],
    );
    if (!still) return;
    const result: MigrationResult = {
      productsMigrated: 0,
      colorsCreated: 0,
      variantsCreated: 0,
      differing: [],
      linesLinked: 0,
      stockRowsUpdated: 0,
      productsNowSoldOut: [],
      summariesUpdated: 0,
    };
    await m.query(
      `DELETE FROM product_variant WHERE "productId" = $1 AND "categoryId" IS NOT NULL`,
      [id],
    );
    await this.migrateProducts(m, [id], result);
    // its list summary too (colours for the filter); migrateProducts may
    // already have written this product row, so this adds no new lock
    await refreshProductSummaries(m, [id]);
    this.logger.warn(
      `Product ${id} still had its stock only in the old rows; converted it to shared stock (${result.variantsCreated} sizes).`,
    );
  }

  /* ------------------------------------------------------------------ */
  /* Keeping the old rows in step                                        */
  /* ------------------------------------------------------------------ */

  /**
   * product_size_category.quantity = this size's stock over every colour
   * (retired variants count 0). A size-less row of a product with sizes
   * only lists it in a type, so it gets 0. Returns rows changed.
   *
   * Call inside the transaction, AFTER its variant updates. Lock order is
   * the same everywhere (variants lowest id first, then these rows by
   * product and id, then product rows), so two writers can't deadlock.
   *
   * The rows are locked in their OWN statement first. Under READ COMMITTED
   * the UPDATE below then takes a fresh snapshot, so if another order for
   * the same size (another colour) committed while we waited, its change
   * is counted. Computing the total inside the locking UPDATE itself would
   * use the old snapshot and could write a stale total.
   */
  async deriveStockRows(m: EntityManager, productIds: number[]): Promise<number> {
    const ids = [...new Set(productIds.map(Number))]
      .filter(Number.isInteger)
      .sort((a, b) => a - b);
    if (!ids.length) return 0;
    await m.query(
      `SELECT id FROM product_size_category
        WHERE "productId" = ANY($1::int[])
        ORDER BY "productId", id FOR UPDATE`,
      [ids],
    );
    const rows = await updateReturning(m,
      `WITH want AS (
         SELECT s.id,
                COALESCE((SELECT SUM(v.stock) FROM product_variant v
                           WHERE v."productId" = s."productId"
                             AND v."categoryId" IS NULL AND NOT v.retired
                             AND v."sizeId" IS NOT DISTINCT FROM s."sizeId"), 0)::int AS q
           FROM product_size_category s
          WHERE s."productId" = ANY($1::int[])
          ORDER BY s."productId", s.id
       )
       UPDATE product_size_category s SET quantity = want.q
         FROM want WHERE s.id = want.id AND s.quantity IS DISTINCT FROM want.q
       RETURNING s.id`,
      [ids],
    );
    return rows.length;
  }

  /** Units left over every sellable variant of a product. */
  async stockTotal(m: EntityManager, productId: number): Promise<number> {
    const [r] = await m.query(
      `SELECT COALESCE(SUM(stock), 0)::int AS n FROM product_variant
        WHERE "productId" = $1 AND "categoryId" IS NULL AND NOT retired`,
      [productId],
    );
    return Number(r?.n) || 0;
  }

  /* ------------------------------------------------------------------ */
  /* Finding variants                                                    */
  /* ------------------------------------------------------------------ */

  async variantById(m: EntityManager, id: number): Promise<VariantRow | null> {
    if (!Number.isInteger(Number(id))) return null;
    const [r] = await m.query(`${VARIANT_SELECT} WHERE v.id = $1`, [Number(id)]);
    return r ? toRow(r) : null;
  }

  async variantsOfProducts(
    m: EntityManager,
    productIds: number[],
    { includeRetired = false } = {},
  ): Promise<VariantRow[]> {
    const ids = [...new Set(productIds.map(Number))].filter(Number.isInteger);
    if (!ids.length) return [];
    const rows = await m.query(
      `${VARIANT_SELECT}
        WHERE v."productId" = ANY($1::int[]) AND v."categoryId" IS NULL
          ${includeRetired ? '' : 'AND NOT v.retired'}
        ORDER BY v."productId", pc."sortOrder", pc.id, v."sizeId" NULLS FIRST, v.id`,
      [ids],
    );
    return rows.map(toRow);
  }

  /**
   * Is the product listed in this product type in this size? Stock is
   * shared, but a line's type still decides its size chart, labels and
   * reports, so a type only sells the sizes it lists (as before phase 2).
   */
  async isListed(
    m: EntityManager,
    productId: number,
    categoryId: number,
    sizeId: number | null,
  ): Promise<boolean> {
    const [r] = await m.query(
      `SELECT 1 FROM product_size_category
        WHERE "productId" = $1 AND "categoryId" = $2
          AND "sizeId" IS NOT DISTINCT FROM $3::int
        LIMIT 1`,
      [productId, categoryId, sizeId],
    );
    return !!r;
  }

  /**
   * The variant an order line sells from: its own (even if retired - the
   * caller decides), else the old match by product + size name, used only
   * when exactly one sellable variant fits.
   *
   * `listedIn`: the line's product type when SELLING (cart quantity,
   * checkout): null is returned unless that type lists the size. Not
   * passed when putting stock back - a returned item is the same garment
   * whatever type it was sold under.
   */
  async variantForLine(
    m: EntityManager,
    line: { variantId?: number | null; productId: number; size: unknown },
    listedIn?: number | null,
  ): Promise<VariantRow | null> {
    await this.ensureShared(m, line.productId);
    let found: VariantRow | null = null;
    if (line.variantId) {
      const v = await this.variantById(m, line.variantId);
      if (v && v.productId === Number(line.productId)) found = v;
    } else {
      const name = normalizeSizeName(line.size);
      const all = await this.variantsOfProducts(m, [line.productId]);
      const fits = all.filter((v) =>
        name === null ? v.sizeId === null : v.sizeName === name,
      );
      if (fits.length === 1) found = fits[0];
    }
    if (
      found &&
      listedIn !== undefined &&
      listedIn !== null &&
      !(await this.isListed(m, found.productId, Number(listedIn), found.sizeId))
    ) {
      return null;
    }
    return found;
  }

  /**
   * The variant a shopper is adding to the cart. Accepts the new payload
   * (variantId) and the old one (size name, optional colorId) that cached
   * pages still send. Throws a customer-facing error.
   */
  async variantForNewLine(
    m: EntityManager,
    productId: number,
    req: {
      variantId?: unknown;
      colorId?: unknown;
      size?: unknown;
      categoryId?: unknown;
    },
  ): Promise<VariantRow> {
    const unavailable = () =>
      new HttpException(
        'Sorry, this item is no longer available in that size or colour. Please refresh the page.',
        HttpStatus.CONFLICT,
      );
    const listedOk = async (v: VariantRow) =>
      req.categoryId === undefined ||
      req.categoryId === null ||
      req.categoryId === '' ||
      this.isListed(m, v.productId, Number(req.categoryId), v.sizeId);
    await this.ensureShared(m, productId);
    if (req.variantId !== undefined && req.variantId !== null && req.variantId !== '') {
      const v = await this.variantById(m, Number(req.variantId));
      if (!v || v.productId !== Number(productId) || v.retired) throw unavailable();
      if (!(await listedOk(v))) throw unavailable();
      return v;
    }
    const name = normalizeSizeName(req.size);
    const all = await this.variantsOfProducts(m, [productId]);
    const colours = new Set(all.map((v) => v.productColorId));
    // Without a variant id nobody chose a colour: the old payload's colorId
    // is just the product's main colour (a product card's quick add sends
    // it too). With several colours that would add a colour the shopper
    // never saw, so they must choose on the product page.
    if (colours.size > 1) {
      throw new HttpException(
        'Please choose a colour. If you don\'t see colours, refresh the page.',
        HttpStatus.BAD_REQUEST,
      );
    }
    // One colour: a size has at most one live variant.
    const fits = all.filter((v) =>
      name === null ? v.sizeId === null : v.sizeName === name,
    );
    if (fits.length === 1) {
      if (!(await listedOk(fits[0]))) throw unavailable();
      return fits[0];
    }
    throw unavailable();
  }
}
