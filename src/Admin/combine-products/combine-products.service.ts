import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import {
  CombineInput,
  CombinePlan,
  combineFingerprint,
  planCombine,
  suggestGroups,
} from 'src/Variants/combine-plan';
import { VariantStockService } from 'src/Variants/variant-stock.service';
import { refreshProductSummaries } from 'src/Variants/product-summary';
import { updateReturning } from 'src/Variants/sql';
import { cameBackInStock } from '../stock';

// One combine at a time (pg_advisory_xact_lock namespace, see
// variant-stock.service.ts for 74201-74203).
const COMBINE_LOCK: [number, number] = [74204, 1];
const MAX_OTHERS = 10;

// Listed in the Couples series (two sizes per order line): never combined.
const COUPLES_SQL = `EXISTS (
  SELECT 1 FROM product_size_category s
    JOIN "sub-sub-category" ssc ON ssc.id = s."categoryId"
    JOIN "sub-category" sc ON sc.id = ssc."categoryId"
    JOIN category c ON c.id = sc."categoryId"
   WHERE s."productId" = p.id AND lower(c.name) LIKE 'couple%')`;

const n = (v: any) => Number(v ?? 0);
const nn = (v: any) => (v === null || v === undefined ? null : Number(v));

/* "Combine products" (docs/COMBINE_PRODUCTS.md): fold products that are one
 * design (one per colour, or one per Men/Women line) into one product with
 * several colours. The rules are in src/Variants/combine-plan.ts; this loads
 * the rows, locks them, and applies the plan in ONE transaction, then checks
 * the result before committing. No undo: the admin page asks for a backup. */
@Injectable()
export class CombineProductsService {
  private readonly logger = new Logger('CombineProducts');

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly variantStock: VariantStockService,
  ) {}

  /* ---------------------------------------------------------------- */
  /* What the admin sees                                               */
  /* ---------------------------------------------------------------- */

  /** Products as the combine page shows them. */
  async productCards(m: EntityManager, ids: number[]) {
    const list = [...new Set(ids.map(Number))].filter(Number.isInteger);
    if (!list.length) return [];
    const rows = await m.query(
      `SELECT p.id, p."productId" AS slug, p.name, p.publishable, p."ifStock",
              p."sellingPrice", p."discountPercentage", p."vatPercentage",
              p.filename, p."thumbImage", p."salesCount", p."mergedIntoId",
              p."priceFrom", p."priceTo",
              ${COUPLES_SQL} AS couples,
              COALESCE((SELECT array_agg(COALESCE(c.name, 'No colour') ORDER BY pc."sortOrder", pc.id)
                          FROM product_color pc LEFT JOIN colors c ON c.id = pc."colorId"
                         WHERE pc."productId" = p.id AND NOT pc.retired), '{}') AS colours,
              COALESCE((SELECT array_agg(DISTINCT ssc.name)
                          FROM product_size_category s
                          JOIN "sub-sub-category" ssc ON ssc.id = s."categoryId"
                         WHERE s."productId" = p.id), '{}') AS types,
              COALESCE((SELECT array_agg(DISTINCT sz.name)
                          FROM product_variant v JOIN size sz ON sz.id = v."sizeId"
                         WHERE v."productId" = p.id AND v."categoryId" IS NULL
                           AND NOT v.retired), '{}') AS sizes,
              COALESCE((SELECT SUM(v.stock) FROM product_variant v
                         WHERE v."productId" = p.id AND v."categoryId" IS NULL
                           AND NOT v.retired), 0)::int AS stock
         FROM product p WHERE p.id = ANY($1::int[])`,
      [list],
    );
    const byId = new Map(rows.map((r) => [n(r.id), r]));
    return list
      .filter((id) => byId.has(id))
      .map((id) => {
        const r: any = byId.get(id);
        return {
          id,
          slug: r.slug,
          name: r.name,
          publishable: !!r.publishable,
          ifStock: !!r.ifStock,
          sellingPrice: n(r.sellingPrice),
          discountPercentage: n(r.discountPercentage),
          vatPercentage: n(r.vatPercentage),
          priceFrom: nn(r.priceFrom),
          priceTo: nn(r.priceTo),
          filename: r.filename ?? null,
          thumbImage: r.thumbImage ?? null,
          salesCount: n(r.salesCount),
          mergedIntoId: nn(r.mergedIntoId),
          couples: !!r.couples,
          colours: r.colours || [],
          types: (r.types || []).filter(Boolean),
          sizes: r.sizes || [],
          stock: n(r.stock),
        };
      });
  }

  /** Groups of products that look like one design, best main product first. */
  async suggestions({ sameColour = false }: { sameColour?: boolean } = {}) {
    const m = this.ds.manager;
    const products = await m.query(
      `SELECT p.id, p.name, p."mergedIntoId", ${COUPLES_SQL} AS couples,
              p."colorId",
              COALESCE((SELECT array_agg(DISTINCT COALESCE(pc."colorId", 0))
                          FROM product_color pc
                         WHERE pc."productId" = p.id AND NOT pc.retired), '{}') AS "colourIds"
         FROM product p`,
    );
    const colourNames = (await m.query(`SELECT name FROM colors`)).map((r) => r.name);
    const dismissed = new Set<string>(
      (await m.query(`SELECT "groupKey" FROM product_combine_dismissal`)).map((r) => r.groupKey),
    );
    const groups = suggestGroups(
      products.map((p) => ({
        id: n(p.id),
        name: p.name,
        mergedIntoId: nn(p.mergedIntoId),
        couples: !!p.couples,
        // live colour rows (0 = a "No colour" row); a product without any
        // uses its old single colour
        colourIds: (p.colourIds || []).length
          ? p.colourIds.map((c) => (n(c) === 0 ? null : n(c)))
          : [nn(p.colorId)],
      })),
      colourNames,
      dismissed,
      { sameColour },
    );
    const cards = new Map(
      (await this.productCards(m, groups.flatMap((g) => g.productIds))).map((c) => [c.id, c]),
    );
    return groups.map((g) => {
      const products = g.productIds.map((id) => cards.get(id)).filter(Boolean);
      // Main: published first, then the best seller (its link is the one
      // people have), then the oldest.
      const main = [...products].sort(
        (a, b) =>
          Number(b.publishable) - Number(a.publishable) ||
          b.salesCount - a.salesCount ||
          a.id - b.id,
      )[0];
      return { key: g.key, design: g.design, suggestedMainId: main?.id ?? null, products };
    });
  }

  /** Products to add by hand (name or id), not combined, not Couples. */
  async search(q: unknown) {
    const text = String(q ?? '').trim();
    if (text.length < 2) return [];
    const m = this.ds.manager;
    const asId = /^\d+$/.test(text) ? Number(text) : -1;
    const rows = await m.query(
      `SELECT p.id FROM product p
        WHERE p."mergedIntoId" IS NULL AND NOT ${COUPLES_SQL}
          AND (p.id = $1 OR p.name ILIKE '%' || $2 || '%')
        ORDER BY (p.id = $1) DESC, p.publishable DESC, p.name
        LIMIT 20`,
      [asId, text.replace(/[\\%_]/g, (c) => `\\${c}`)],
    );
    return this.productCards(m, rows.map((r) => n(r.id)));
  }

  async dismiss(productIds: unknown) {
    const ids = this.parseIds(productIds, 'productIds');
    if (ids.length < 2) throw new BadRequestException('A suggestion has at least two products.');
    const key = [...ids].sort((a, b) => a - b).join(',');
    await this.ds.manager.query(
      `INSERT INTO product_combine_dismissal ("groupKey") VALUES ($1) ON CONFLICT ("groupKey") DO NOTHING`,
      [key],
    );
    return { data: { dismissed: key }, audit: { action: 'products.combine.dismiss', entity: 'product', entityId: key } };
  }

  /** Products combined so far (newest first), with where they went. */
  async history() {
    const rows = await this.ds.manager.query(
      `SELECT p.id, p.name, p."mergedIntoId", p."mergedAt", t.name AS "mergedIntoName",
              t."productId" AS "mergedIntoSlug"
         FROM product p LEFT JOIN product t ON t.id = p."mergedIntoId"
        WHERE p."mergedIntoId" IS NOT NULL
        ORDER BY p."mergedAt" DESC NULLS LAST, p.id DESC
        LIMIT 200`,
    );
    return rows.map((r) => ({
      id: n(r.id),
      name: r.name,
      mergedIntoId: n(r.mergedIntoId),
      mergedIntoName: r.mergedIntoName ?? null,
      mergedIntoSlug: r.mergedIntoSlug ?? null,
      mergedAt: r.mergedAt,
    }));
  }

  /* ---------------------------------------------------------------- */
  /* Preview and combine                                               */
  /* ---------------------------------------------------------------- */

  /** Exactly what combining would do, changing nothing. */
  async preview(body: any) {
    const { mainId, otherIds } = this.parseRequest(body);
    const runner = this.ds.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      // inside a transaction that is always rolled back: ensureShared may
      // convert a product still in the old shape, exactly as combining would
      const m = runner.manager;
      const input = await this.load(m, mainId, otherIds, { lock: false });
      const plan = planCombine(input);
      return {
        fingerprint: combineFingerprint(input),
        ...this.summary(plan, input),
        products: await this.productCards(m, [mainId, ...otherIds]),
      };
    } finally {
      await runner.rollbackTransaction().catch(() => undefined);
      await runner.release();
    }
  }

  async combine(body: any) {
    this.variantStock.assertReady();
    const { mainId, otherIds } = this.parseRequest(body);
    const fingerprint = String(body?.fingerprint ?? '');
    if (!fingerprint) {
      throw new BadRequestException('Review the combine first (the preview is missing).');
    }
    const acceptPriceChanges = body?.acceptPriceChanges === true;
    const dropPhotos = this.parseDropPhotos(body?.dropPhotos);

    const result = await this.ds.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock($1, $2)', COMBINE_LOCK);
      const input = await this.load(m, mainId, otherIds, { lock: true });
      if (combineFingerprint(input) !== fingerprint) {
        throw new ConflictException(
          'These products changed since you reviewed them (a colour, size, price, photo or listing). Review again before combining.',
        );
      }
      const plan = planCombine(input, { dropPhotos });
      if (plan.blockers.length) {
        throw new ConflictException(plan.blockers.join(' '));
      }
      if (plan.needsPriceConsent && !acceptPriceChanges) {
        throw new ConflictException(
          'Some prices change when these are combined. Tick that you agree to the new prices.',
        );
      }
      const applied = await this.apply(m, input, plan);
      await this.verify(m, mainId, otherIds);
      return { plan, applied, input };
    });

    const { plan, applied, input } = result;
    this.logger.log(
      `Combined ${otherIds.join(', ')} into ${mainId}: ${plan.colourMoves.length} colours moved, ` +
        `${plan.variantMerges.length} sizes shared, ${plan.differing.length} to recount, ` +
        `${applied.orderLines} order lines and ${applied.openCartLines} cart lines moved.`,
    );
    const data = {
      mainId,
      combined: otherIds,
      ...this.summary(plan, input),
      applied,
      product: (await this.productCards(this.ds.manager, [mainId]))[0] ?? null,
    };
    return {
      data,
      audit: {
        action: 'products.combine',
        entity: 'product',
        entityId: mainId,
        changes: {
          combined: otherIds,
          droppedPhotos: dropPhotos,
          addedSizes: plan.addedSizes,
          recount: plan.differing,
          priceChanges: plan.priceChanges,
          productChanges: plan.productChanges,
          applied,
        },
      },
    };
  }

  /* ---------------------------------------------------------------- */

  private parseIds(raw: unknown, field: string): number[] {
    if (!Array.isArray(raw)) throw new BadRequestException(`${field} must be a list of product ids.`);
    const ids = raw.map((x) => Number(x));
    if (ids.some((x) => !Number.isInteger(x) || x <= 0)) {
      throw new BadRequestException(`${field} must be product ids.`);
    }
    return ids;
  }

  /** The files of the photos the admin unticked (none when left out). */
  private parseDropPhotos(raw: unknown): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > 500) {
      throw new BadRequestException('dropPhotos must be a list of photo files.');
    }
    if (raw.some((f) => typeof f !== 'string' || f.length === 0 || f.length > 500)) {
      throw new BadRequestException('dropPhotos must be a list of photo files.');
    }
    return [...new Set(raw as string[])];
  }

  private parseRequest(body: any) {
    const mainId = Number(body?.mainId);
    if (!Number.isInteger(mainId) || mainId <= 0) {
      throw new BadRequestException('Choose the main product.');
    }
    const otherIds = this.parseIds(body?.otherIds, 'otherIds');
    if (otherIds.length === 0) {
      throw new BadRequestException('Choose at least one product to combine into the main one.');
    }
    if (otherIds.length > MAX_OTHERS) {
      throw new BadRequestException(`Combine at most ${MAX_OTHERS} products at a time.`);
    }
    if (new Set([mainId, ...otherIds]).size !== otherIds.length + 1) {
      throw new BadRequestException('A product is chosen twice.');
    }
    return { mainId, otherIds };
  }

  /** The rows the plan needs; with `lock`, locked in the usual order. */
  private async load(
    m: EntityManager,
    mainId: number,
    otherIds: number[],
    { lock }: { lock: boolean },
  ): Promise<CombineInput> {
    const ids = [mainId, ...otherIds];
    const sorted = [...ids].sort((a, b) => a - b);
    for (const id of sorted) {
      // a product still only in the old stock rows is converted first
      const [exists] = await m.query(`SELECT 1 FROM product WHERE id = $1`, [id]);
      if (exists) await this.variantStock.ensureShared(m, id);
    }
    if (lock) {
      // Lock order, as checkout takes them: order lines (lowest id first),
      // then variants, then stock rows, then products. Checkout claims its
      // lines before touching stock, so taking the lines LAST here would
      // deadlock with an order placed at the same moment.
      await m.query(
        `SELECT id FROM cart WHERE "productId" = ANY($1::int[]) ORDER BY id FOR UPDATE`,
        [[...otherIds].sort((a, b) => a - b)],
      );
      await m.query(
        `SELECT id FROM product_variant WHERE "productId" = ANY($1::int[]) ORDER BY id FOR UPDATE`,
        [sorted],
      );
      await m.query(
        `SELECT id FROM product_size_category WHERE "productId" = ANY($1::int[])
          ORDER BY "productId", id FOR UPDATE`,
        [sorted],
      );
      await m.query(`SELECT id FROM product WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [sorted]);
    }
    const products = await m.query(
      `SELECT p.id, p.name, p."sellingPrice", p."discountPercentage", p."vatPercentage",
              p."colorId", p.filename, p."thumbImage", p."mergedIntoId", ${COUPLES_SQL} AS couples
         FROM product p WHERE p.id = ANY($1::int[])`,
      [sorted],
    );
    const colours = await m.query(
      `SELECT pc.id, pc."productId", pc."colorId", c.name AS "colorName", pc.retired, pc."sortOrder"
         FROM product_color pc LEFT JOIN colors c ON c.id = pc."colorId"
        WHERE pc."productId" = ANY($1::int[])`,
      [sorted],
    );
    const variants = await m.query(
      `SELECT v.id, v."productId", v."productColorId", v."sizeId", s.name AS "sizeName",
              v.stock, v.retired, v."priceOverride"
         FROM product_variant v LEFT JOIN size s ON s.id = v."sizeId"
        WHERE v."productId" = ANY($1::int[]) AND v."categoryId" IS NULL`,
      [sorted],
    );
    const listings = await m.query(
      `SELECT l.id, l."productId", l."categoryId", l."sizeId",
              t.name AS "categoryName", s.name AS "sizeName"
         FROM product_size_category l
         LEFT JOIN "sub-sub-category" t ON t.id = l."categoryId"
         LEFT JOIN size s ON s.id = l."sizeId"
        WHERE l."productId" = ANY($1::int[])`,
      [sorted],
    );
    const pictures = await m.query(
      `SELECT id, "productId", "productColorId", filename, thumb, "isThumbnail", "sortOrder"
         FROM "product-pictures"
        WHERE "productId" = ANY($1::int[])`,
      [sorted],
    );
    return {
      mainId,
      otherIds,
      products: products.map((p) => ({
        id: n(p.id),
        name: p.name,
        sellingPrice: n(p.sellingPrice),
        discountPercentage: n(p.discountPercentage),
        vatPercentage: n(p.vatPercentage),
        colorId: nn(p.colorId),
        filename: p.filename ?? null,
        thumbImage: p.thumbImage ?? null,
        mergedIntoId: nn(p.mergedIntoId),
        couples: !!p.couples,
      })),
      colours: colours.map((c) => ({
        id: n(c.id),
        productId: n(c.productId),
        colorId: nn(c.colorId),
        colorName: c.colorName ?? null,
        retired: !!c.retired,
        sortOrder: n(c.sortOrder),
      })),
      variants: variants.map((v) => ({
        id: n(v.id),
        productId: n(v.productId),
        productColorId: n(v.productColorId),
        sizeId: nn(v.sizeId),
        sizeName: v.sizeName ?? null,
        stock: n(v.stock),
        retired: !!v.retired,
        priceOverride: nn(v.priceOverride),
      })),
      listings: listings.map((l) => ({
        id: n(l.id),
        productId: n(l.productId),
        categoryId: nn(l.categoryId),
        sizeId: nn(l.sizeId),
        categoryName: l.categoryName ?? null,
        sizeName: l.sizeName ?? null,
      })),
      pictures: pictures
        .filter((p) => p.filename)
        .map((p) => ({
          id: n(p.id),
          productId: n(p.productId),
          productColorId: nn(p.productColorId),
          filename: p.filename,
          sortOrder: n(p.sortOrder),
          thumb: p.thumb ?? null,
          isThumbnail: !!p.isThumbnail,
        })),
    };
  }

  /** What the admin needs to read before agreeing. */
  private summary(plan: CombinePlan, input: CombineInput) {
    const others = new Set(input.otherIds);
    return {
      blockers: plan.blockers,
      photos: plan.photos,
      addedSizes: plan.addedSizes,
      newColours: plan.newColours,
      sharedColours: plan.sharedColours,
      differing: plan.differing,
      priceChanges: plan.priceChanges,
      productChanges: plan.productChanges,
      needsPriceConsent: plan.needsPriceConsent,
      moves: {
        listings: plan.listingMoves.length,
        duplicateListings: plan.listingDeletes.length,
        photos: plan.pictureMoves.length + plan.pictureInserts.length,
        droppedPhotos: plan.pictureDeletes.length,
        addedListings: plan.listingInserts.length,
        sizes: input.variants.filter((v) => others.has(v.productId) && !v.retired).length,
      },
    };
  }

  private async apply(m: EntityManager, input: CombineInput, plan: CombinePlan) {
    const mainId = input.mainId;
    const others = input.otherIds;
    const totalBefore = await this.variantStock.stockTotal(m, mainId);

    // 1. Colours: new ones move over; the main product's revived ones.
    for (const mv of plan.colourMoves) {
      await m.query(
        `UPDATE product_color SET "productId" = $2, "sortOrder" = $3, "updatedAt" = now() WHERE id = $1`,
        [mv.rowId, mainId, mv.sortOrder],
      );
    }
    if (plan.colourRevives.length) {
      await m.query(
        `UPDATE product_color SET retired = false, "updatedAt" = now() WHERE id = ANY($1::int[])`,
        [plan.colourRevives],
      );
    }

    // 2. Sizes: moved ones keep their stock; shared ones fold into the main
    //    product's (order lines first, so nothing is left pointing at a
    //    deleted variant).
    for (const mv of plan.variantMoves) {
      await m.query(
        `UPDATE product_variant SET "productId" = $2, "productColorId" = $3, "updatedAt" = now() WHERE id = $1`,
        [mv.variantId, mainId, mv.productColorId],
      );
    }
    for (const mg of plan.variantMerges) {
      await m.query(`UPDATE cart SET "variantId" = $2 WHERE "variantId" = $1`, [mg.fromId, mg.intoId]);
      await m.query(`DELETE FROM product_variant WHERE id = $1`, [mg.fromId]);
    }
    for (const u of plan.variantUpdates) {
      await m.query(
        `UPDATE product_variant SET stock = $2, retired = $3, "updatedAt" = now() WHERE id = $1`,
        [u.variantId, u.stock, u.retired],
      );
    }
    if (plan.emptiedColourRows.length) {
      const [left] = await m.query(
        `SELECT count(*)::int AS n FROM product_variant WHERE "productColorId" = ANY($1::int[])`,
        [plan.emptiedColourRows],
      );
      if (n(left?.n) !== 0) throw new Error('combine: a folded colour still has sizes');
      await m.query(
        `UPDATE product_color SET retired = true, "updatedAt" = now() WHERE id = ANY($1::int[])`,
        [plan.emptiedColourRows],
      );
    }
    for (const ph of plan.placeholderColours) {
      await m.query(
        `INSERT INTO product_color ("productId", "colorId", "sortOrder", retired) VALUES ($1, $2, 0, true)`,
        [ph.productId, ph.colorId],
      );
    }

    // 3. One price per size, the same for every colour.
    for (const sp of plan.sizePrices) {
      await m.query(
        `UPDATE product_variant SET "priceOverride" = $3, "updatedAt" = now()
          WHERE "productId" = $1 AND "categoryId" IS NULL
            AND "sizeId" IS NOT DISTINCT FROM $2::int
            AND "priceOverride" IS DISTINCT FROM $3::int`,
        [mainId, sp.sizeId, sp.priceOverride],
      );
    }

    // 4. Listings.
    if (plan.listingDeletes.length) {
      await m.query(`DELETE FROM product_size_category WHERE id = ANY($1::int[])`, [plan.listingDeletes]);
    }
    if (plan.listingMoves.length) {
      await m.query(
        `UPDATE product_size_category SET "productId" = $2 WHERE id = ANY($1::int[])`,
        [plan.listingMoves, mainId],
      );
    }
    // every type lists every size (quantity is set from the shared stock in
    // step 11)
    for (const li of plan.listingInserts) {
      await m.query(
        `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity)
         VALUES ($1, $2, $3, 0)`,
        [mainId, li.categoryId, li.sizeId],
      );
    }

    // 5. Every line (open carts and past orders): it keeps its own copy of
    //    name, colour, size and price; pointing at the main product means a
    //    later cancel or return restocks the right shelf.
    const lines = await updateReturning(
      m,
      `UPDATE cart SET "productId" = $2 WHERE "productId" = ANY($1::int[]) RETURNING id, "isBought"`,
      [others, mainId],
    );
    const openCartLines = lines.filter((l) => !l.isBought).length;

    // 6. Photos (rows only; files are shared, never deleted here).
    if (plan.pictureDeletes.length) {
      await m.query(`DELETE FROM "product-pictures" WHERE id = ANY($1::int[])`, [plan.pictureDeletes]);
    }
    for (const pm of plan.pictureMoves) {
      await m.query(
        `UPDATE "product-pictures" SET "productId" = $2, "productColorId" = $3, "sortOrder" = $4 WHERE id = $1`,
        [pm.id, mainId, pm.productColorId, pm.sortOrder],
      );
    }
    for (const pi of plan.pictureInserts) {
      await m.query(
        `INSERT INTO "product-pictures" (filename, thumb, "isThumbnail", "isFeatured", "productId", "productColorId", "sortOrder")
         VALUES ($1, $2, false, false, $3, $4, $5)`,
        [pi.filename, pi.thumb, mainId, pi.productColorId, pi.sortOrder],
      );
    }

    // 7. Wishlists and views: one per shopper on the main product.
    let wishes = 0;
    let views = 0;
    for (const otherId of others) {
      await m.query(
        `DELETE FROM "wish-list" b
          WHERE b."productId" = $1
            AND EXISTS (SELECT 1 FROM "wish-list" a WHERE a."productId" = $2
                         AND a."customerId" IS NOT DISTINCT FROM b."customerId")`,
        [otherId, mainId],
      );
      wishes += (
        await updateReturning(
          m,
          `UPDATE "wish-list" SET "productId" = $2 WHERE "productId" = $1 RETURNING id`,
          [otherId, mainId],
        )
      ).length;
      await m.query(
        `UPDATE view_product a SET count = a.count + b.count
           FROM view_product b
          WHERE b."productId" = $1 AND a."productId" = $2
            AND a."userId" IS NOT DISTINCT FROM b."userId"`,
        [otherId, mainId],
      );
      await m.query(
        `DELETE FROM view_product b
          WHERE b."productId" = $1
            AND EXISTS (SELECT 1 FROM view_product a WHERE a."productId" = $2
                         AND a."userId" IS NOT DISTINCT FROM b."userId")`,
        [otherId, mainId],
      );
      views += (
        await updateReturning(
          m,
          `UPDATE view_product SET "productId" = $2 WHERE "productId" = $1 RETURNING id`,
          [otherId, mainId],
        )
      ).length;
    }

    // 8. Home page rows show the main product instead (once).
    const sections = await m.query(
      `SELECT id, "productIds" FROM "home-section" WHERE "productIds" && $1::int[] ORDER BY id FOR UPDATE`,
      [others],
    );
    const otherSet = new Set(others);
    for (const s of sections) {
      const out: number[] = [];
      for (const raw of s.productIds || []) {
        const id = otherSet.has(Number(raw)) ? mainId : Number(raw);
        if (!out.includes(id)) out.push(id);
      }
      await m.query(`UPDATE "home-section" SET "productIds" = $2::int[] WHERE id = $1`, [s.id, out]);
    }

    // 9. The main product: counters, first colour, "in stock".
    await m.query(
      `UPDATE product SET
         "totalViews" = "totalViews" + COALESCE((SELECT SUM("totalViews") FROM product WHERE id = ANY($2::int[])), 0),
         "salesCount" = "salesCount" + COALESCE((SELECT SUM("salesCount") FROM product WHERE id = ANY($2::int[])), 0),
         -- it now sells their product types too: no badge of its own -> theirs
         "ageBadge" = COALESCE("ageBadge",
           (SELECT "ageBadge" FROM product WHERE id = ANY($2::int[]) AND "ageBadge" IS NOT NULL ORDER BY id LIMIT 1))
       WHERE id = $1`,
      [mainId, others],
    );
    await m.query(
      `UPDATE product p SET "colorId" = f."colorId"
         FROM (SELECT pc."colorId" FROM product_color pc
                WHERE pc."productId" = $1 AND NOT pc.retired
                ORDER BY pc."sortOrder", pc.id LIMIT 1) f
        WHERE p.id = $1 AND p."colorId" IS DISTINCT FROM f."colorId"`,
      [mainId],
    );

    // 10. The combined products: hidden, pointing at the main product.
    await m.query(
      `UPDATE product SET publishable = false, "ifStock" = false,
              "mergedIntoId" = $2, "mergedAt" = now()
        WHERE id = ANY($1::int[])`,
      [others, mainId],
    );

    // 11. Old stock rows show the shared numbers; card summaries.
    await this.variantStock.deriveStockRows(m, [mainId, ...others]);
    const totalAfter = await this.variantStock.stockTotal(m, mainId);
    if (totalAfter <= 0) {
      await m.query(`UPDATE product SET "ifStock" = false WHERE id = $1`, [mainId]);
    } else if (cameBackInStock(totalBefore, totalAfter)) {
      await m.query(`UPDATE product SET "ifStock" = true WHERE id = $1`, [mainId]);
    }
    await refreshProductSummaries(m, [mainId, ...others]);

    return {
      orderLines: lines.length - openCartLines,
      openCartLines,
      wishes,
      views,
      homeSections: sections.length,
      stockBefore: totalBefore,
      stockAfter: totalAfter,
    };
  }

  /**
   * Inside the transaction, before committing: the combined products hold
   * nothing any more, and the main product is consistent (the same rules
   * variants:check applies). Any problem rolls everything back.
   */
  private async verify(m: EntityManager, mainId: number, otherIds: number[]) {
    const problems: string[] = [];
    const [c] = await m.query(
      `SELECT
         (SELECT count(*) FROM product_variant WHERE "productId" = ANY($1::int[]))::int AS variants,
         (SELECT count(*) FROM product_size_category WHERE "productId" = ANY($1::int[]))::int AS listings,
         (SELECT count(*) FROM cart WHERE "productId" = ANY($1::int[]))::int AS lines,
         (SELECT count(*) FROM "product-pictures" WHERE "productId" = ANY($1::int[]))::int AS pictures,
         (SELECT count(*) FROM product_color WHERE "productId" = ANY($1::int[]) AND NOT retired)::int AS colours,
         (SELECT count(*) FROM product p WHERE p.id = ANY($1::int[])
             AND NOT EXISTS (SELECT 1 FROM product_color pc WHERE pc."productId" = p.id))::int AS "noColourRow",
         (SELECT count(*) FROM cart c JOIN product_variant v ON v.id = c."variantId"
           WHERE c."productId" = $2 AND v."productId" <> $2)::int AS "foreignVariant",
         (SELECT count(*) FROM product_variant WHERE "productId" = $2 AND stock < 0)::int AS negative`,
      [otherIds, mainId],
    );
    for (const [k, msg] of [
      ['variants', 'combined products still have sizes'],
      ['listings', 'combined products are still listed'],
      ['lines', 'order lines still point at combined products'],
      ['pictures', 'combined products still have photos'],
      ['colours', 'combined products still sell a colour'],
      ['noColourRow', 'a combined product has no colour row'],
      ['foreignVariant', 'an order line points at another product\'s size'],
      ['negative', 'negative stock'],
    ] as const) {
      if (n(c[k]) !== 0) problems.push(msg);
    }
    const dupes = await m.query(
      `SELECT 1 FROM product_variant WHERE "productId" = $1 AND "categoryId" IS NULL
        GROUP BY "productColorId", "sizeId" HAVING count(*) > 1 LIMIT 1`,
      [mainId],
    );
    if (dupes.length) problems.push('a colour has one size twice');
    const unsellable = await m.query(
      `SELECT 1 FROM product_size_category s
        WHERE s."productId" = $1
          AND NOT EXISTS (SELECT 1 FROM product_variant v
                           WHERE v."productId" = s."productId" AND v."categoryId" IS NULL
                             AND NOT v.retired AND v."sizeId" IS NOT DISTINCT FROM s."sizeId")
          AND NOT (s."sizeId" IS NULL AND EXISTS (
                SELECT 1 FROM product_size_category o
                 WHERE o."productId" = s."productId" AND o."sizeId" IS NOT NULL))
        LIMIT 1`,
      [mainId],
    );
    if (unsellable.length) problems.push('a listed size has nothing to sell');
    // every type lists every size
    const gaps = await m.query(
      `SELECT 1
         FROM (SELECT DISTINCT "categoryId" FROM product_size_category
                WHERE "productId" = $1 AND "categoryId" IS NOT NULL) t
        CROSS JOIN (SELECT DISTINCT "sizeId" FROM product_size_category
                     WHERE "productId" = $1 AND "sizeId" IS NOT NULL) s
        WHERE NOT EXISTS (SELECT 1 FROM product_size_category l
                           WHERE l."productId" = $1 AND l."categoryId" = t."categoryId"
                             AND l."sizeId" = s."sizeId")
        LIMIT 1`,
      [mainId],
    );
    if (gaps.length) problems.push('a type does not list every size');
    const mismatch = await m.query(
      `SELECT 1 FROM product_size_category s
        WHERE s."productId" = $1
          AND s.quantity <> COALESCE((SELECT SUM(v.stock) FROM product_variant v
                 WHERE v."productId" = s."productId" AND v."categoryId" IS NULL
                   AND NOT v.retired AND v."sizeId" IS NOT DISTINCT FROM s."sizeId"), 0)
        LIMIT 1`,
      [mainId],
    );
    if (mismatch.length) problems.push('old stock rows differ from the shared stock');
    const prices = await m.query(
      `SELECT 1 FROM product_variant WHERE "productId" = $1 AND "categoryId" IS NULL AND NOT retired
        GROUP BY "sizeId" HAVING count(DISTINCT COALESCE("priceOverride", -1)) > 1 LIMIT 1`,
      [mainId],
    );
    if (prices.length) problems.push('a size has two prices');
    if (problems.length) {
      this.logger.error(`Combine into ${mainId} refused by its own check: ${problems.join('; ')}`);
      throw new ConflictException(
        `Nothing was changed: the combined product failed a safety check (${problems.join('; ')}). Please report this.`,
      );
    }
  }
}
