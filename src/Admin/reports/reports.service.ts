/* Admin reports (read-only). Business rules, shared with the dashboard and
 * src/Admin/order-totals.ts:
 *
 *   - An order counts when it is not a draft and has at least one bought
 *     line. Cancelled and Returned orders are not sales (orderStateSql).
 *   - Item revenue = SUM(cart.totalPrice). totalPrice already goes down when
 *     items are cancelled or returned, and is 0 once the whole order is.
 *   - Delivery revenue = "buying-history".deliveryFee, ONCE PER ORDER (never
 *     summed over cart rows). The app already drops it to 0 when an order is
 *     cancelled before it ships.
 *   - Nothing is estimated: a value the app didn't record (the original of a
 *     line ordered before it was saved, the discount on old lines) is
 *     reported as "not recorded", never guessed.
 *
 * Every report runs in ONE read-only, repeatable-read transaction, so its
 * numbers come from the same snapshot and nothing can be written, with a
 * statement timeout. All values are bind parameters; the only SQL built from
 * code is from constants and whitelisted sort keys.
 */
import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  bdNowWallClock,
  bucketKeys,
  bucketSql,
  deliveredSql,
  fillBuckets,
  GUEST_EMAIL_SQL_RE,
  hours1,
  likePattern,
  maskPhone,
  MAX_RANGE_DAYS,
  num,
  numOrNull,
  orderStateSql,
  orderTimeOffsetMinutes,
  orderTimeSql,
  Paging,
  phoneKeySql,
  ratio,
  ReportRange,
} from './report-range';

type Query = (sql: string, params?: unknown[]) => Promise<any[]>;

/** Collects bind values and hands out their $n placeholders. */
class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

export interface Viewer {
  finance: boolean; // finance:view - money figures
  contact: boolean; // customers:contact - full phone numbers
}

export const PRODUCT_SORTS = ['units', 'revenue', 'orders', 'removedRate', 'name'] as const;
export const INVENTORY_SORTS = ['stock', 'sold', 'sellThrough', 'daysLeft', 'lastSold', 'name'] as const;
export const INVENTORY_LISTS = ['all', 'low', 'out', 'dead'] as const;
export const CUSTOMER_SORTS = ['spend', 'orders', 'lastOrder'] as const;
export const DIRS = ['desc', 'asc'] as const;

export type Dir = (typeof DIRS)[number];

// Whitelisted ORDER BY expressions (never request text).
const PRODUCT_ORDER: Record<(typeof PRODUCT_SORTS)[number], string> = {
  units: 'units',
  revenue: 'revenue',
  orders: 'orders',
  removedRate: 'removed_rate',
  name: 'lower(name)',
};
const INVENTORY_ORDER: Record<(typeof INVENTORY_SORTS)[number], string> = {
  stock: 'stock',
  sold: 'sold',
  sellThrough: 'sell_through',
  daysLeft: 'days_left',
  lastSold: 'last_at',
  name: 'lower(product)',
};
const CUSTOMER_ORDER: Record<(typeof CUSTOMER_SORTS)[number], string> = {
  spend: 'spend',
  orders: 'orders',
  lastOrder: 'last_at',
};
const SQL_DIR: Record<Dir, string> = { asc: 'ASC', desc: 'DESC' };

// The order timeline (components/orderComp.js), in order. Column names are
// constants; the step averages only use orders that have BOTH dates.
const STEPS = [
  { key: 'received', label: 'Placed → Received', from: 'BuyingDate', to: 'receivedDate' },
  { key: 'processed', label: 'Received → Processed', from: 'receivedDate', to: 'processedDate' },
  { key: 'readyToShip', label: 'Processed → Ready to ship', from: 'processedDate', to: 'readyToShipDate' },
  { key: 'droppedOff', label: 'Ready to ship → Dropped off', from: 'readyToShipDate', to: 'droppedOffDate' },
  { key: 'out', label: 'Dropped off → Out for delivery', from: 'droppedOffDate', to: 'outDate' },
  { key: 'delivered', label: 'Out for delivery → Delivered', from: 'outDate', to: 'deliveredDate' },
  { key: 'placedToShipped', label: 'Placed → Dropped off (total)', from: 'BuyingDate', to: 'droppedOffDate' },
  { key: 'placedToDelivered', label: 'Placed → Delivered (total)', from: 'BuyingDate', to: 'deliveredDate' },
] as const;

const page = <T>(items: T[], total: number, paging: Paging) => ({
  items,
  total,
  page: paging.page,
  pageSize: paging.pageSize,
  totalPages: Math.max(1, Math.ceil(total / paging.pageSize)),
});

/** Money: a number for finance viewers, null (hidden) for everyone else. */
const money = (viewer: Viewer, v: unknown): number | null => (viewer.finance ? num(v) : null);

@Injectable()
export class ReportsService {
  /** Minutes added to stored order dates to get Bangladesh time, from this
   * server's clock (report-range.ts). */
  private readonly offset = orderTimeOffsetMinutes();

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /* ---------------------------------------------------------------- */
  /* Plumbing                                                          */
  /* ---------------------------------------------------------------- */

  private async readOnly<T>(fn: (q: Query) => Promise<T>): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await runner.query(`SET LOCAL statement_timeout = '20s'`);
      const result = await fn((sql, params) => runner.query(sql, params));
      await runner.query('COMMIT');
      return result;
    } catch (err) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await runner.release();
    }
  }

  /** An order's date as Bangladesh wall-clock time. */
  private at(alias = 'h', column = 'BuyingDate') {
    return orderTimeSql(`${alias}."${column}"`, this.offset);
  }

  /** CTE `o`: the orders placed in the range (any state), one row each. */
  private ordersCte(p: Params, range: ReportRange) {
    const at = this.at();
    return `o AS (
      SELECT h.id,
             ${at} AS at,
             coalesce(h."deliveryFee", 0)::bigint AS fee,
             h."isPickup" AS pickup,
             h.region, h.city, h.phone_no AS phone, h."fullName" AS name,
             coalesce(nullif(trim(pm.name), ''), 'Not recorded') AS payment,
             ${orderStateSql()} AS state,
             ${deliveredSql()} AS delivered
        FROM "buying-history" h
        LEFT JOIN "delivery-status" ds ON ds.id = h."deliveryStatusId"
        LEFT JOIN "payment-method" pm ON pm.id = h."paymentMethodId"
       WHERE h."isDraft" = false
         AND ${at} >= ${p.add(range.fromStart)}::timestamp
         AND ${at} < ${p.add(range.toEnd)}::timestamp
         AND EXISTS (SELECT 1 FROM cart c0 WHERE c0."historyId" = h.id AND c0."isBought" = true)
    )`;
  }

  /** CTE `x`: `o` plus each order's item total and units (summed per order
   * first, so the order's delivery fee is never repeated per line). */
  private orderTotalsCte() {
    return `ot AS (
      SELECT c."historyId" AS id,
             coalesce(sum(c."totalPrice"), 0)::bigint AS items,
             coalesce(sum(c."Quantity"), 0)::bigint AS units
        FROM cart c
        JOIN o ON o.id = c."historyId"
       WHERE c."isBought" = true
       GROUP BY c."historyId"
    ),
    x AS (SELECT o.*, ot.items, ot.units FROM o JOIN ot ON ot.id = o.id)`;
  }

  private rangeInfo(range: ReportRange) {
    return {
      from: range.from,
      to: range.to,
      days: range.days,
      groupBy: range.groupBy,
      generatedAt: bdNowWallClock(),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Sales                                                             */
  /* ---------------------------------------------------------------- */

  async sales(range: ReportRange) {
    return this.readOnly(async (q) => {
      const p = new Params();
      const head = `WITH ${this.ordersCte(p, range)}, ${this.orderTotalsCte()}`;

      const [k] = await q(
        `${head}
         SELECT count(*) FILTER (WHERE state = 'active') AS orders,
                coalesce(sum(items) FILTER (WHERE state = 'active'), 0) AS items,
                coalesce(sum(fee) FILTER (WHERE state = 'active'), 0) AS delivery,
                coalesce(sum(units) FILTER (WHERE state = 'active'), 0) AS units,
                count(*) FILTER (WHERE state = 'active' AND delivered) AS delivered_orders,
                coalesce(sum(items + fee) FILTER (WHERE state = 'active' AND delivered), 0) AS delivered_revenue,
                count(*) FILTER (WHERE state = 'cancelled') AS cancelled,
                count(*) FILTER (WHERE state = 'returned') AS returned,
                count(*) AS placed
           FROM x`,
        p.values,
      );

      const [lines] = await q(
        `WITH ${this.ordersCte(new Params(), range)}
         SELECT coalesce(sum(c."orderedTotalPrice" - c."totalPrice") FILTER (WHERE c."orderedTotalPrice" IS NOT NULL), 0) AS removed_value,
                coalesce(sum(c."orderedQuantity" - c."Quantity") FILTER (WHERE c."orderedQuantity" IS NOT NULL), 0) AS removed_units,
                count(*) FILTER (WHERE c."orderedTotalPrice" IS NULL) AS lines_without_original,
                count(*) AS lines
           FROM cart c
           JOIN o ON o.id = c."historyId"
          WHERE c."isBought" = true`,
        p.values,
      );

      const bucket = bucketSql('at', range.groupBy);
      const trendRows = await q(
        `${head}
         SELECT ${bucket} AS bucket, count(*) AS orders,
                coalesce(sum(items + fee), 0) AS revenue, coalesce(sum(units), 0) AS units
           FROM x WHERE state = 'active'
          GROUP BY 1 ORDER BY 1`,
        p.values,
      );

      const byPayment = await q(
        `${head}
         SELECT payment AS name, count(*) AS orders, coalesce(sum(items + fee), 0) AS revenue
           FROM x WHERE state = 'active'
          GROUP BY payment ORDER BY revenue DESC, name`,
        p.values,
      );

      const byRegion = await q(
        `${head}
         SELECT coalesce(nullif(trim(region), ''), 'Not recorded') AS region,
                coalesce(nullif(trim(city), ''), 'Not recorded') AS city,
                count(*) AS orders, coalesce(sum(items + fee), 0) AS revenue
           FROM x WHERE state = 'active'
          GROUP BY 1, 2 ORDER BY revenue DESC, region, city`,
        p.values,
      );

      const byType = await q(
        `WITH ${this.ordersCte(new Params(), range)}
         SELECT ssc.id AS id, coalesce(ssc.name, 'Not recorded') AS name,
                coalesce(sum(c."Quantity"), 0) AS units, coalesce(sum(c."totalPrice"), 0) AS revenue,
                count(DISTINCT c."historyId") AS orders
           FROM cart c
           JOIN o ON o.id = c."historyId"
           LEFT JOIN "sub-sub-category" ssc ON ssc.id = c."categoryId"
          WHERE c."isBought" = true AND o.state = 'active'
          GROUP BY ssc.id, ssc.name ORDER BY revenue DESC, name`,
        p.values,
      );

      const byDiscount = await q(
        `WITH ${this.ordersCte(new Params(), range)}
         SELECT CASE WHEN c."discountPercent" > 0 THEN coalesce(c."discountSource", 'unknown') ELSE 'none' END AS source,
                count(*) AS lines, coalesce(sum(c."Quantity"), 0) AS units, coalesce(sum(c."totalPrice"), 0) AS revenue,
                round(sum(c."discountPercent" * c."Quantity")::numeric / nullif(sum(c."Quantity"), 0), 1) AS avg_percent
           FROM cart c
           JOIN o ON o.id = c."historyId"
          WHERE c."isBought" = true AND o.state = 'active'
          GROUP BY 1 ORDER BY revenue DESC`,
        p.values,
      );

      const items = num(k.items);
      const delivery = num(k.delivery);
      const orders = num(k.orders);
      const revenue = items + delivery;
      const discounted = byDiscount.filter((r) => r.source !== 'none');

      return {
        range: this.rangeInfo(range),
        kpis: {
          revenue,
          itemsRevenue: items,
          deliveryRevenue: delivery,
          orders,
          avgOrderValue: orders > 0 ? Math.round((revenue / orders) * 100) / 100 : null,
          unitsSold: num(k.units),
          deliveredOrders: num(k.delivered_orders),
          deliveredRevenue: num(k.delivered_revenue),
          discountedRevenue: discounted.reduce((s, r) => s + num(r.revenue), 0),
          discountedUnits: discounted.reduce((s, r) => s + num(r.units), 0),
          ordersPlaced: num(k.placed),
          cancelledOrders: num(k.cancelled),
          returnedOrders: num(k.returned),
          removedItemsValue: num(lines.removed_value),
          removedUnits: num(lines.removed_units),
          linesWithoutOriginal: num(lines.lines_without_original),
        },
        trend: fillBuckets(
          bucketKeys(range),
          trendRows.map((r) => ({ bucket: r.bucket, orders: num(r.orders), revenue: num(r.revenue), units: num(r.units) })),
          (b) => ({ bucket: b, orders: 0, revenue: 0, units: 0 }),
        ),
        byPaymentMethod: byPayment.map((r) => ({
          name: r.name,
          orders: num(r.orders),
          revenue: num(r.revenue),
          share: ratio(num(r.revenue), revenue),
        })),
        byRegion: byRegion.map((r) => ({
          region: r.region,
          city: r.city,
          orders: num(r.orders),
          revenue: num(r.revenue),
        })),
        byProductType: byType.map((r) => ({
          id: numOrNull(r.id),
          name: r.name,
          units: num(r.units),
          orders: num(r.orders),
          revenue: num(r.revenue),
        })),
        byDiscountSource: byDiscount.map((r) => ({
          source: r.source, // 'product' | 'type' | 'unknown' | 'none' (no discount, or not recorded)
          lines: num(r.lines),
          units: num(r.units),
          revenue: num(r.revenue),
          avgPercent: r.source === 'none' ? null : numOrNull(r.avg_percent),
        })),
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Products (a tab of Sales)                                         */
  /* ---------------------------------------------------------------- */

  async products(
    range: ReportRange,
    opts: {
      paging: Paging;
      sort: (typeof PRODUCT_SORTS)[number];
      dir: Dir;
      q?: unknown;
      productId?: number | null;
    },
  ) {
    return this.readOnly(async (q) => {
      const p = new Params();
      const head = `WITH ${this.ordersCte(p, range)},
        pr AS (
          SELECT c."productId" AS pid,
                 max(coalesce(pp.name, c."ProductName")) AS name,
                 max(pp."productId") AS slug,
                 coalesce(sum(c."Quantity") FILTER (WHERE o.state = 'active'), 0) AS units,
                 coalesce(sum(c."totalPrice") FILTER (WHERE o.state = 'active'), 0) AS revenue,
                 count(DISTINCT c."historyId") FILTER (WHERE o.state = 'active') AS orders,
                 coalesce(sum(c."orderedQuantity") FILTER (WHERE c."orderedQuantity" IS NOT NULL), 0) AS ordered_units,
                 coalesce(sum(c."orderedQuantity" - c."Quantity") FILTER (WHERE c."orderedQuantity" IS NOT NULL), 0) AS removed_units,
                 count(*) FILTER (WHERE c."orderedQuantity" IS NULL) AS lines_without_original
            FROM cart c
            JOIN o ON o.id = c."historyId"
            LEFT JOIN product pp ON pp.id = c."productId"
           WHERE c."isBought" = true
           GROUP BY c."productId"
        ),
        pr2 AS (
          SELECT pr.*, CASE WHEN ordered_units > 0 THEN removed_units::float / ordered_units END AS removed_rate
            FROM pr
        )`;
      const toRow = (r: any) => ({
        productId: numOrNull(r.pid),
        name: r.name || 'Deleted product',
        slug: r.slug || null,
        units: num(r.units),
        revenue: num(r.revenue),
        orders: num(r.orders),
        orderedUnits: num(r.ordered_units),
        removedUnits: num(r.removed_units),
        removedRate: r.removed_rate === null ? null : Math.round(Number(r.removed_rate) * 10000) / 10000,
        linesWithoutOriginal: num(r.lines_without_original),
      });

      const top = await q(
        `${head} SELECT * FROM pr2 WHERE units > 0 ORDER BY units DESC, revenue DESC, lower(name) LIMIT 20`,
        p.values,
      );
      const bottom = await q(
        `${head} SELECT * FROM pr2 WHERE units > 0 ORDER BY units ASC, revenue ASC, lower(name) LIMIT 20`,
        p.values,
      );

      const lp = new Params();
      lp.values.push(...p.values);
      const pattern = likePattern(opts.q);
      const where = pattern ? `WHERE name ILIKE ${lp.add(pattern)}` : '';
      const [{ n: listTotal }] = await q(`${head} SELECT count(*) AS n FROM pr2 ${where}`, lp.values);
      const listRows = await q(
        `${head}
         SELECT * FROM pr2 ${where}
          ORDER BY ${PRODUCT_ORDER[opts.sort]} ${SQL_DIR[opts.dir]} NULLS LAST, lower(name), pid
          LIMIT ${lp.add(opts.paging.pageSize)} OFFSET ${lp.add(opts.paging.offset)}`,
        lp.values,
      );

      // Colour and size across all products (sold units, active orders).
      const colourLabel = `coalesce(nullif(trim(c."colorName"), ''), vcol.name, 'Not recorded')`;
      const sizeLabel = `coalesce(nullif(trim(c.size), ''), vsz.name,
          nullif(concat_ws(' / ', nullif(trim(c."maleSize"), ''), nullif(trim(c."femaleSize"), '')), ''), 'Not recorded')`;
      const variantJoins = `
           LEFT JOIN product_variant v ON v.id = c."variantId"
           LEFT JOIN product_color pc ON pc.id = v."productColorId"
           LEFT JOIN colors vcol ON vcol.id = pc."colorId"
           LEFT JOIN size vsz ON vsz.id = v."sizeId"`;
      const byColour = await q(
        `WITH ${this.ordersCte(new Params(), range)}
         SELECT ${colourLabel} AS name, coalesce(sum(c."Quantity"), 0) AS units, coalesce(sum(c."totalPrice"), 0) AS revenue
           FROM cart c JOIN o ON o.id = c."historyId" ${variantJoins}
          WHERE c."isBought" = true AND o.state = 'active'
          GROUP BY 1 ORDER BY units DESC, name LIMIT 100`,
        p.values,
      );
      const bySize = await q(
        `WITH ${this.ordersCte(new Params(), range)}
         SELECT ${sizeLabel} AS name, coalesce(sum(c."Quantity"), 0) AS units, coalesce(sum(c."totalPrice"), 0) AS revenue
           FROM cart c JOIN o ON o.id = c."historyId" ${variantJoins}
          WHERE c."isBought" = true AND o.state = 'active'
          GROUP BY 1 ORDER BY units DESC, name LIMIT 100`,
        p.values,
      );

      // One product's colour x size breakdown, when asked for.
      let variants = null;
      if (opts.productId) {
        const vp = new Params();
        vp.values.push(...p.values);
        const rows = await q(
          `WITH ${this.ordersCte(new Params(), range)}
           SELECT ${colourLabel} AS colour, ${sizeLabel} AS size,
                  coalesce(sum(c."Quantity") FILTER (WHERE o.state = 'active'), 0) AS units,
                  coalesce(sum(c."totalPrice") FILTER (WHERE o.state = 'active'), 0) AS revenue,
                  coalesce(sum(c."orderedQuantity" - c."Quantity") FILTER (WHERE c."orderedQuantity" IS NOT NULL), 0) AS removed_units
             FROM cart c JOIN o ON o.id = c."historyId" ${variantJoins}
            WHERE c."isBought" = true AND c."productId" = ${vp.add(opts.productId)}
            GROUP BY 1, 2 ORDER BY 1, 2 LIMIT 500`,
          vp.values,
        );
        variants = rows.map((r) => ({
          colour: r.colour,
          size: r.size,
          units: num(r.units),
          revenue: num(r.revenue),
          removedUnits: num(r.removed_units),
        }));
      }

      return {
        range: this.rangeInfo(range),
        top: top.map(toRow),
        bottom: bottom.map(toRow),
        products: page(listRows.map(toRow), num(listTotal), opts.paging),
        byColour: byColour.map((r) => ({ name: r.name, units: num(r.units), revenue: num(r.revenue) })),
        bySize: bySize.map((r) => ({ name: r.name, units: num(r.units), revenue: num(r.revenue) })),
        variants,
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Inventory                                                         */
  /* ---------------------------------------------------------------- */

  async inventory(
    range: ReportRange,
    opts: {
      paging: Paging;
      lowStock: number;
      deadDays: number;
      list: (typeof INVENTORY_LISTS)[number];
      sort: (typeof INVENTORY_SORTS)[number];
      dir: Dir;
      q?: unknown;
    },
    nowMs = Date.now(),
  ) {
    return this.readOnly(async (q) => {
      const p = new Params();
      const at = this.at();
      const nowWall = bdNowWallClock(nowMs);
      const deadSince = bdNowWallClock(nowMs - opts.deadDays * 86400000);
      const lookback = bdNowWallClock(nowMs - MAX_RANGE_DAYS * 86400000);
      const days = p.add(range.days);
      const low = p.add(opts.lowStock);
      const dead = p.add(deadSince);

      // Stock: product_variant (docs/PRODUCT_VARIANTS.md) - live colours and
      // sizes of products that weren't merged into another.
      const head = `WITH ${this.ordersCte(p, range)},
        sold AS (
          SELECT c."variantId" AS vid, sum(c."Quantity") AS units
            FROM cart c JOIN o ON o.id = c."historyId"
           WHERE c."isBought" = true AND o.state = 'active' AND c."variantId" IS NOT NULL
           GROUP BY 1
        ),
        recent AS (
          SELECT c."variantId" AS vid, max(${at}) AS last_at
            FROM cart c
            JOIN "buying-history" h ON h.id = c."historyId"
            LEFT JOIN "delivery-status" ds ON ds.id = h."deliveryStatusId"
           WHERE c."isBought" = true AND c."Quantity" > 0 AND c."variantId" IS NOT NULL
             AND h."isDraft" = false AND ${orderStateSql()} = 'active'
             AND ${at} >= ${p.add(lookback)}::timestamp AND ${at} < ${p.add(nowWall)}::timestamp + interval '1 day'
           GROUP BY 1
        ),
        inv AS (
          SELECT v.id AS vid, pp.id AS pid, pp.name AS product, pp."productId" AS slug, pp.publishable,
                 coalesce(col.name, 'No colour') AS colour, coalesce(sz.name, 'One size') AS size,
                 pc."sortOrder" AS colour_order, sz.id AS size_order,
                 v.stock, coalesce(sold.units, 0) AS sold, recent.last_at,
                 (v.stock > 0 AND v.stock <= ${low}::int) AS is_low,
                 (v.stock > 0 AND (recent.last_at IS NULL OR recent.last_at < ${dead}::timestamp)) AS is_dead,
                 CASE WHEN coalesce(sold.units, 0) + greatest(v.stock, 0) > 0
                      THEN coalesce(sold.units, 0)::float / (coalesce(sold.units, 0) + greatest(v.stock, 0)) END AS sell_through,
                 CASE WHEN v.stock <= 0 THEN 0
                      WHEN coalesce(sold.units, 0) > 0 THEN v.stock::float * ${days}::int / sold.units END AS days_left
            FROM product_variant v
            JOIN product_color pc ON pc.id = v."productColorId"
            JOIN product pp ON pp.id = v."productId"
            LEFT JOIN colors col ON col.id = pc."colorId"
            LEFT JOIN size sz ON sz.id = v."sizeId"
            LEFT JOIN sold ON sold.vid = v.id
            LEFT JOIN recent ON recent.vid = v.id
           WHERE v.retired = false AND pc.retired = false
             AND pp."mergedIntoId" IS NULL AND v."categoryId" IS NULL
        )`;

      const [k] = await q(
        `${head}
         SELECT count(*) AS variants, count(DISTINCT pid) AS products,
                coalesce(sum(greatest(stock, 0)), 0) AS units_in_stock,
                count(*) FILTER (WHERE is_low) AS low,
                count(*) FILTER (WHERE stock <= 0) AS out,
                count(*) FILTER (WHERE is_dead) AS dead,
                coalesce(sum(sold), 0) AS sold
           FROM inv`,
        p.values,
      );

      const [unmatched] = await q(
        `WITH ${this.ordersCte(new Params(), range)}
         SELECT coalesce(sum(c."Quantity"), 0) AS units, count(*) AS lines
           FROM cart c JOIN o ON o.id = c."historyId"
          WHERE c."isBought" = true AND o.state = 'active' AND c."variantId" IS NULL`,
        // ordersCte(new Params()) numbers its own $1/$2: the range bounds.
        [range.fromStart, range.toEnd],
      );

      const lp = new Params();
      lp.values.push(...p.values);
      const filters: string[] = [];
      if (opts.list === 'low') filters.push('is_low');
      if (opts.list === 'out') filters.push('stock <= 0');
      if (opts.list === 'dead') filters.push('is_dead');
      const pattern = likePattern(opts.q);
      if (pattern) filters.push(`product ILIKE ${lp.add(pattern)}`);
      const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

      const [{ n: total }] = await q(`${head} SELECT count(*) AS n FROM inv ${where}`, lp.values);
      const rows = await q(
        `${head}
         SELECT *, to_char(last_at, 'YYYY-MM-DD HH24:MI') AS last_sold
           FROM inv ${where}
          ORDER BY ${INVENTORY_ORDER[opts.sort]} ${SQL_DIR[opts.dir]} NULLS LAST,
                   lower(product), pid, colour_order, size_order, vid
          LIMIT ${lp.add(opts.paging.pageSize)} OFFSET ${lp.add(opts.paging.offset)}`,
        lp.values,
      );

      return {
        range: this.rangeInfo(range),
        settings: { lowStock: opts.lowStock, deadDays: opts.deadDays, list: opts.list },
        kpis: {
          products: num(k.products),
          variants: num(k.variants),
          unitsInStock: num(k.units_in_stock),
          lowStock: num(k.low),
          outOfStock: num(k.out),
          deadStock: num(k.dead),
          unitsSold: num(k.sold),
          unmatchedUnitsSold: num(unmatched.units),
          unmatchedLines: num(unmatched.lines),
        },
        rows: page(
          rows.map((r) => ({
            variantId: num(r.vid),
            productId: num(r.pid),
            product: r.product,
            slug: r.slug,
            publishable: !!r.publishable,
            colour: r.colour,
            size: r.size,
            stock: num(r.stock),
            sold: num(r.sold),
            sellThrough: r.sell_through === null ? null : Math.round(Number(r.sell_through) * 10000) / 10000,
            daysLeft: r.days_left === null ? null : Math.round(Number(r.days_left) * 10) / 10,
            lastSoldAt: r.last_sold || null,
          })),
          num(total),
          opts.paging,
        ),
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Customers                                                         */
  /* ---------------------------------------------------------------- */

  async customers(
    range: ReportRange,
    viewer: Viewer,
    opts: { paging: Paging; sort: (typeof CUSTOMER_SORTS)[number]; dir: Dir },
  ) {
    return this.readOnly(async (q) => {
      const p = new Params();
      const at = this.at();
      const from = p.add(range.fromStart);
      const to = p.add(range.toEnd);
      const guestRe = p.add(GUEST_EMAIL_SQL_RE);

      // Every counted order up to the end of the range (for "first order
      // ever"), with its customer: an account by email, a guest by phone
      // (guests get a new email on every device).
      // One pass over the bought lines (set-based, no per-order lookups): each
      // order's item total and its first line, whose customer is the order's.
      const head = `WITH oc AS (
          SELECT c."historyId" AS id, min(c.id) AS first_line, coalesce(sum(c."totalPrice"), 0)::bigint AS items
            FROM cart c
           WHERE c."isBought" = true AND c."historyId" IS NOT NULL
           GROUP BY c."historyId"
        ),
        base AS (
          SELECT h.id, ${at} AS at, coalesce(h."deliveryFee", 0)::bigint AS fee, oc.items,
                 h."fullName" AS name, h.phone_no AS phone, h.region,
                 u.email,
                 (u.email IS NULL OR u.email ~* ${guestRe}) AS guest
            FROM "buying-history" h
            JOIN oc ON oc.id = h.id
            LEFT JOIN cart c1 ON c1.id = oc.first_line
            LEFT JOIN users u ON u.id = c1."customerId"
            LEFT JOIN "delivery-status" ds ON ds.id = h."deliveryStatusId"
           WHERE h."isDraft" = false AND ${orderStateSql()} = 'active'
             AND ${at} < ${to}::timestamp
        ),
        keyed AS (
          SELECT base.*,
                 CASE WHEN NOT guest THEN 'email:' || lower(email)
                      ELSE coalesce('phone:' || ${phoneKeySql('base.phone')}, 'guest:' || coalesce(lower(email), id::text)) END AS ckey
            FROM base
        ),
        firsts AS (SELECT ckey, min(at) AS first_at FROM keyed GROUP BY ckey),
        inr AS (SELECT k.* FROM keyed k WHERE k.at >= ${from}::timestamp),
        per AS (
          SELECT inr.ckey, bool_and(inr.guest) AS guest, count(*) AS orders,
                 sum(inr.items + inr.fee) AS spend, max(inr.at) AS last_at, f.first_at,
                 (array_agg(inr.name ORDER BY inr.at DESC))[1] AS name,
                 (array_agg(inr.phone ORDER BY inr.at DESC))[1] AS phone,
                 (array_agg(inr.email ORDER BY inr.at DESC))[1] AS email,
                 (array_agg(inr.region ORDER BY inr.at DESC))[1] AS region
            FROM inr JOIN firsts f ON f.ckey = inr.ckey
           GROUP BY inr.ckey, f.first_at
        )`;

      const [k] = await q(
        `${head}
         SELECT count(*) AS customers,
                count(*) FILTER (WHERE first_at >= ${from}::timestamp) AS new_customers,
                count(*) FILTER (WHERE orders >= 2) AS repeat_customers,
                count(*) FILTER (WHERE NOT guest) AS account_customers,
                count(*) FILTER (WHERE guest) AS guest_customers,
                coalesce(sum(orders) FILTER (WHERE NOT guest), 0) AS account_orders,
                coalesce(sum(orders) FILTER (WHERE guest), 0) AS guest_orders,
                coalesce(sum(spend), 0) AS spend
           FROM per`,
        p.values,
      );

      const byRegion = await q(
        `${head}
         SELECT coalesce(nullif(trim(region), ''), 'Not recorded') AS region,
                count(DISTINCT ckey) AS customers, count(*) AS orders, coalesce(sum(items + fee), 0) AS spend
           FROM inr GROUP BY 1 ORDER BY customers DESC, region LIMIT 200`,
        p.values,
      );

      const lp = new Params();
      lp.values.push(...p.values);
      // Without finance:view, spend is hidden - and isn't used to rank either.
      const sort = !viewer.finance && opts.sort === 'spend' ? 'orders' : opts.sort;
      const total = num(k.customers);
      const rows = await q(
        `${head}
         SELECT *, to_char(last_at, 'YYYY-MM-DD HH24:MI') AS last_order, to_char(first_at, 'YYYY-MM-DD HH24:MI') AS first_order
           FROM per
          ORDER BY ${CUSTOMER_ORDER[sort]} ${SQL_DIR[opts.dir]} NULLS LAST, orders DESC, ckey
          LIMIT ${lp.add(opts.paging.pageSize)} OFFSET ${lp.add(opts.paging.offset)}`,
        lp.values,
      );

      const customers = num(k.customers);
      const newCustomers = num(k.new_customers);
      return {
        range: this.rangeInfo(range),
        moneyHidden: !viewer.finance,
        phonesMasked: !viewer.contact,
        kpis: {
          customers,
          newCustomers,
          returningCustomers: customers - newCustomers,
          repeatCustomers: num(k.repeat_customers),
          repeatRate: ratio(num(k.repeat_customers), customers),
          accountCustomers: num(k.account_customers),
          guestCustomers: num(k.guest_customers),
          accountOrders: num(k.account_orders),
          guestOrders: num(k.guest_orders),
          spend: money(viewer, k.spend),
        },
        byRegion: byRegion.map((r) => ({
          region: r.region,
          customers: num(r.customers),
          orders: num(r.orders),
          spend: money(viewer, r.spend),
        })),
        customers: page(
          rows.map((r) => ({
            // a guest's key holds their phone: masked like the phone itself
            key:
              !viewer.contact && String(r.ckey).startsWith('phone:')
                ? `phone:${maskPhone(String(r.ckey).slice(6))}`
                : r.ckey,
            type: r.guest ? 'guest' : 'account',
            name: r.name || null,
            // a guest's email is made up by the shop: not shown
            email: r.guest ? null : r.email,
            phone: viewer.contact ? r.phone || null : maskPhone(r.phone),
            region: r.region || null,
            orders: num(r.orders),
            spend: money(viewer, r.spend),
            firstOrderAt: r.first_order,
            lastOrderAt: r.last_order,
            isNew: r.first_order >= `${range.from} 00:00`,
          })),
          total,
          opts.paging,
        ),
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Operations (Order insights)                                       */
  /* ---------------------------------------------------------------- */

  async operations(
    range: ReportRange,
    viewer: Viewer,
    opts: { paging: Paging; stuckDays: number },
    nowMs = Date.now(),
  ) {
    return this.readOnly(async (q) => {
      const p = new Params();
      const head = `WITH ${this.ordersCte(p, range)}`;

      const [k] = await q(
        `${head}
         SELECT count(*) AS orders,
                count(*) FILTER (WHERE state = 'active') AS active,
                count(*) FILTER (WHERE state = 'cancelled') AS cancelled,
                count(*) FILTER (WHERE state = 'returned') AS returned,
                count(*) FILTER (WHERE state = 'active' AND delivered) AS delivered,
                count(*) FILTER (WHERE pickup) AS pickup,
                count(*) FILTER (WHERE NOT pickup) AS home_delivery
           FROM o`,
        p.values,
      );

      // Hours between two steps, only over orders that have BOTH dates (a
      // skipped step is left out, never counted as 0). A pair recorded
      // backwards is a data error: counted, not averaged.
      const stepSql = STEPS.map((s, i) => {
        const a = `h."${s.from}"`;
        const b = `h."${s.to}"`;
        const both = `${a} IS NOT NULL AND ${b} IS NOT NULL`;
        const hrs = `extract(epoch FROM (${b} - ${a})) / 3600.0`;
        return `count(*) FILTER (WHERE ${both} AND ${b} >= ${a}) AS s${i}_n,
                avg(${hrs}) FILTER (WHERE ${both} AND ${b} >= ${a}) AS s${i}_avg,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY ${hrs}) FILTER (WHERE ${both} AND ${b} >= ${a}) AS s${i}_median,
                count(*) FILTER (WHERE ${both} AND ${b} < ${a}) AS s${i}_bad`;
      }).join(',\n');
      const [s] = await q(
        `${head}
         SELECT ${stepSql}
           FROM o JOIN "buying-history" h ON h.id = o.id`,
        p.values,
      );
      const steps = STEPS.map((st, i) => ({
        key: st.key,
        label: st.label,
        orders: num(s[`s${i}_n`]),
        avgHours: hours1(s[`s${i}_avg`]),
        medianHours: hours1(s[`s${i}_median`]),
        outOfOrder: num(s[`s${i}_bad`]),
      }));

      const reasons = await q(
        `${head}
         SELECT (array_agg(coalesce(nullif(trim(r.reason), ''), 'No reason given') ORDER BY r.id))[1] AS reason,
                count(*) AS requests,
                count(*) FILTER (WHERE r."isApproved") AS approved,
                count(*) FILTER (WHERE r."rejectedAt" IS NOT NULL) AS rejected,
                count(*) FILTER (WHERE NOT r."isApproved" AND r."rejectedAt" IS NULL) AS pending,
                coalesce(sum(r."unitsRemoved") FILTER (WHERE r."isApproved"), 0) AS units_removed
           FROM "returnORcancel" r
           JOIN cart c ON c.id = r."cartId"
           JOIN o ON o.id = c."historyId"
          GROUP BY lower(coalesce(nullif(trim(r.reason), ''), 'No reason given'))
          ORDER BY requests DESC, reason LIMIT 50`,
        p.values,
      );

      // Stuck: still open, not handed to the courier, placed more than
      // stuckDays ago (as of now, not limited to the range; looks back at
      // most two years).
      const sp = new Params();
      const at = this.at();
      const stuckBefore = sp.add(bdNowWallClock(nowMs - opts.stuckDays * 86400000));
      const lookback = sp.add(bdNowWallClock(nowMs - MAX_RANGE_DAYS * 86400000));
      const nowWall = sp.add(bdNowWallClock(nowMs));
      const stuckHead = `WITH s AS (
          SELECT h.id, ${at} AS at, h."fullName" AS name, h.phone_no AS phone, h."isPickup" AS pickup,
                 coalesce(ds.name, 'Pending') AS status,
                 CASE WHEN h."readyToShipDate" IS NOT NULL THEN 'Ready to ship'
                      WHEN h."processedDate" IS NOT NULL THEN 'Processed'
                      WHEN h."receivedDate" IS NOT NULL THEN 'Received'
                      ELSE 'Placed' END AS last_step
            FROM "buying-history" h
            LEFT JOIN "delivery-status" ds ON ds.id = h."deliveryStatusId"
           WHERE h."isDraft" = false AND ${orderStateSql()} = 'active'
             AND h."droppedOffDate" IS NULL AND h."outDate" IS NULL AND h."deliveredDate" IS NULL
             AND h."returnDate" IS NULL AND h."courierInfoId" IS NULL
             AND NOT ${deliveredSql()}
             AND ${at} < ${stuckBefore}::timestamp AND ${at} >= ${lookback}::timestamp
             AND EXISTS (SELECT 1 FROM cart c0 WHERE c0."historyId" = h.id AND c0."isBought" = true)
        )`;
      const [{ n: stuckTotal }] = await q(`${stuckHead} SELECT count(*) AS n FROM s`, sp.values.slice(0, 2));
      const stuckRows = await q(
        `${stuckHead}
         SELECT id, name, phone, pickup, status, last_step,
                to_char(at, 'YYYY-MM-DD HH24:MI') AS placed_at,
                floor(extract(epoch FROM (${nowWall}::timestamp - at)) / 86400) AS age_days
           FROM s ORDER BY at ASC, id ASC
          LIMIT ${sp.add(opts.paging.pageSize)} OFFSET ${sp.add(opts.paging.offset)}`,
        sp.values,
      );

      const orders = num(k.orders);
      const total = num(stuckTotal);
      return {
        range: this.rangeInfo(range),
        settings: { stuckDays: opts.stuckDays },
        phonesMasked: !viewer.contact,
        kpis: {
          orders,
          activeOrders: num(k.active),
          deliveredOrders: num(k.delivered),
          cancelledOrders: num(k.cancelled),
          returnedOrders: num(k.returned),
          cancelRate: ratio(num(k.cancelled), orders),
          returnRate: ratio(num(k.returned), orders),
          pickupOrders: num(k.pickup),
          homeDeliveryOrders: num(k.home_delivery),
        },
        steps,
        reasons: reasons.map((r) => ({
          reason: r.reason,
          requests: num(r.requests),
          approved: num(r.approved),
          rejected: num(r.rejected),
          pending: num(r.pending),
          unitsRemoved: num(r.units_removed),
        })),
        stuck: page(
          stuckRows.map((r) => ({
            orderId: num(r.id),
            name: r.name || null,
            phone: viewer.contact ? r.phone || null : maskPhone(r.phone),
            pickup: !!r.pickup,
            status: r.status,
            lastStep: r.last_step,
            placedAt: r.placed_at,
            ageDays: num(r.age_days),
          })),
          total,
          opts.paging,
        ),
      };
    });
  }
}
