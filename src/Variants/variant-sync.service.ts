import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import {
  isNoop,
  planVariantSync,
  ProductSnapshot,
  SyncPlan,
} from './variant-sync.plan';

// Arbitrary constant: the first half of the advisory lock key, so these
// locks can't collide with any other pg_advisory_* use. Second half = product id.
const LOCK_NAMESPACE = 74201;

/* Phase 1 of the product-variants rollout (docs/PRODUCT_VARIANTS.md).
 *
 * Keeps product_color + product_variant equal to product.color +
 * product_size_category. product_size_category stays the source of truth
 * and nothing reads the variant tables yet, so:
 *
 *   - every public method is "safe": it logs and swallows its own errors. A
 *     sync problem can never fail a product save, a stock change or an order;
 *   - drift is repaired by the next sync of that product, and by the full
 *     sync on every app start.
 *
 * Kill switch: VARIANT_SYNC=off in .env disables all of it.
 */
@Injectable()
export class VariantSyncService implements OnApplicationBootstrap {
  private readonly logger = new Logger('VariantSync');

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  private get enabled() {
    return String(process.env.VARIANT_SYNC || '').toLowerCase() !== 'off';
  }

  onApplicationBootstrap() {
    // Not awaited: app start-up time stays exactly as before. Concurrent
    // per-product syncs are serialised by the advisory lock.
    if (this.enabled) void this.syncAllSafely();
  }

  /** Mirror one product. Never throws. */
  async syncProductSafely(productId: number): Promise<SyncPlan | null> {
    if (!this.enabled || !Number.isInteger(Number(productId))) return null;
    try {
      return await this.syncProduct(Number(productId));
    } catch (err) {
      this.logger.error(
        `Could not mirror product ${productId}: ${(err as Error)?.message}`,
      );
      return null;
    }
  }

  /** Mirror the products on one order (after a cancel/return/delete put stock back). Never throws. */
  async syncProductsOfOrderSafely(historyId: number): Promise<void> {
    if (!this.enabled) return;
    try {
      const rows: { id: number }[] = await this.ds.query(
        'SELECT "id" FROM "cart" WHERE "historyId" = $1',
        [Number(historyId)],
      );
      await this.syncProductsOfCartsSafely(rows.map((r) => Number(r.id)));
    } catch (err) {
      this.logger.error(
        `Could not mirror products of order ${historyId}: ${(err as Error)?.message}`,
      );
    }
  }

  /** Mirror the products behind these cart rows (after an order). Never throws. */
  async syncProductsOfCartsSafely(cartIds: number[]): Promise<void> {
    if (!this.enabled) return;
    try {
      const ids = (cartIds || []).map(Number).filter(Number.isInteger);
      if (ids.length === 0) return;
      const rows: { productId: number | null }[] = await this.ds.query(
        'SELECT DISTINCT "productId" FROM "cart" WHERE "id" = ANY($1::int[])',
        [ids],
      );
      for (const r of rows) {
        if (r.productId != null) await this.syncProductSafely(r.productId);
      }
    } catch (err) {
      this.logger.error(
        `Could not mirror products of carts ${cartIds}: ${(err as Error)?.message}`,
      );
    }
  }

  /** Mirror every product. Never throws. Returns counts for logs/tests. */
  async syncAllSafely(): Promise<{
    products: number;
    changed: number;
    failed: number;
    duplicateKeys: number;
  }> {
    const result = { products: 0, changed: 0, failed: 0, duplicateKeys: 0 };
    if (!this.enabled) return result;
    let ids: number[] = [];
    try {
      const rows: { id: number }[] = await this.ds.query(
        'SELECT "id" FROM "product" ORDER BY "id"',
      );
      ids = rows.map((r) => r.id);
    } catch (err) {
      this.logger.error(
        `Full sync could not list products: ${(err as Error)?.message}`,
      );
      return result;
    }
    for (const id of ids) {
      result.products += 1;
      try {
        const plan = await this.syncProduct(id);
        if (plan && !isNoop(plan)) result.changed += 1;
        if (plan) result.duplicateKeys += plan.duplicatePscKeys.length;
      } catch (err) {
        result.failed += 1;
        this.logger.error(
          `Could not mirror product ${id}: ${(err as Error)?.message}`,
        );
      }
    }
    const msg = `Variant mirror: ${result.products} products, ${result.changed} updated, ${result.failed} failed, ${result.duplicateKeys} duplicate size rows`;
    if (result.failed || result.duplicateKeys) this.logger.warn(msg);
    else this.logger.log(msg);
    return result;
  }

  /** Mirror one product, in its own transaction. Throws on DB errors. */
  async syncProduct(productId: number): Promise<SyncPlan | null> {
    return this.ds.transaction(async (m) => {
      // Serialise syncs of the same product (two orders at once, boot sync
      // racing a product save, several app instances...).
      await m.query('SELECT pg_advisory_xact_lock($1, $2)', [
        LOCK_NAMESPACE,
        productId,
      ]);

      const snapshot = await this.loadSnapshot(m, productId);
      if (!snapshot) return null; // product deleted meanwhile; FKs cascade
      const plan = planVariantSync(snapshot);
      if (!isNoop(plan)) await this.apply(m, plan);
      if (plan.duplicatePscKeys.length) {
        this.logger.warn(
          `Product ${productId} has duplicate size rows (category:size) ${plan.duplicatePscKeys.join(', ')}; the variant uses the lowest-id row.`,
        );
      }
      return plan;
    });
  }

  private async loadSnapshot(
    m: EntityManager,
    productId: number,
  ): Promise<ProductSnapshot | null> {
    const [product] = await m.query(
      'SELECT "id", "colorId" FROM "product" WHERE "id" = $1',
      [productId],
    );
    if (!product) return null;
    const pscs = await m.query(
      'SELECT "id", "categoryId", "sizeId", "quantity" FROM "product_size_category" WHERE "productId" = $1',
      [productId],
    );
    const productColors = await m.query(
      'SELECT "id", "colorId" FROM "product_color" WHERE "productId" = $1',
      [productId],
    );
    const variants = await m.query(
      'SELECT "id", "productColorId", "categoryId", "sizeId", "stock" FROM "product_variant" WHERE "productId" = $1',
      [productId],
    );
    return {
      productId,
      colorId: product.colorId ?? null,
      pscs,
      productColors,
      variants,
    };
  }

  private async apply(m: EntityManager, plan: SyncPlan) {
    // Order matters for the unique index: remove rows first, then add.
    for (const op of plan.variantOps) {
      if (op.kind === 'deleteVariant') {
        await m.query('DELETE FROM "product_variant" WHERE "id" = $1', [
          op.variantId,
        ]);
      }
    }
    let createdColorId: number | undefined;
    for (const op of plan.colorOps) {
      if (op.kind === 'deleteColor') {
        await m.query('DELETE FROM "product_color" WHERE "id" = $1', [
          op.productColorId,
        ]);
      } else if (op.kind === 'updateColor') {
        await m.query(
          'UPDATE "product_color" SET "colorId" = $1, "updatedAt" = now() WHERE "id" = $2',
          [op.colorId, op.productColorId],
        );
      } else {
        const [row] = await m.query(
          'INSERT INTO "product_color" ("productId", "colorId", "sortOrder") VALUES ($1, $2, 0) RETURNING "id"',
          [plan.productId, op.colorId],
        );
        createdColorId = row.id;
      }
    }
    for (const op of plan.variantOps) {
      if (op.kind === 'updateStock') {
        await m.query(
          'UPDATE "product_variant" SET "stock" = $1, "updatedAt" = now() WHERE "id" = $2',
          [op.stock, op.variantId],
        );
      } else if (op.kind === 'createVariant') {
        const productColorId = op.productColorId ?? createdColorId;
        if (productColorId === undefined) {
          throw new Error('planner created a variant without a colour');
        }
        await m.query(
          'INSERT INTO "product_variant" ("productId", "productColorId", "categoryId", "sizeId", "stock") VALUES ($1, $2, $3, $4, $5)',
          [plan.productId, productColorId, op.categoryId, op.sizeId, op.stock],
        );
      }
    }
  }
}
