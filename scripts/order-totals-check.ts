/* Read-only report for "cancel/return lowers the order total".
 * Safe to run against production, before or after the deploy.
 *
 *   npm run totals:check
 *
 * Uses DB_* from .env (override with real env vars). Opens a READ ONLY
 * transaction and does NOT boot the app, so it cannot change anything.
 *
 * Lists orders the new code will NOT fix by itself (report only - nothing
 * is changed, by decision):
 *   1. lines where the OLD approval code took units off but left the total
 *      (it took 1 per click, even for a bigger request, and could approve
 *      the same request twice) - their total is higher than what is left
 *   2. orders cancelled/returned BEFORE the deploy - their lines still carry
 *      their full totals (the dashboard already leaves them out of sales)
 * Plus what the deploy changes for pending work:
 *   3. pending requests on cancelled/returned orders (will be refused)
 *   4. lines ordered before the deploy (priced per unit from their total
 *      when a request on them is approved)
 */
import 'dotenv/config';
import { Client } from 'pg';

const FINAL = `(h."cancelDate" IS NOT NULL OR h."returnDate" IS NOT NULL
  OR lower(regexp_replace(trim(coalesce(d.name, '')), '[_-]+', ' ', 'g'))
     IN ('cancelled', 'canceled', 'returned', 'product returned'))`;

async function run() {
  const client = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    console.log(
      `\nDatabase: ${process.env.DB_NAME} @ ${process.env.DB_HOST} (read-only)`,
    );

    const cols = async (table: string) =>
      new Set(
        (
          await client.query(
            `SELECT column_name FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = $1`,
            [table],
          )
        ).rows.map((r) => r.column_name),
      );
    const deployed =
      (await cols('returnORcancel')).has('unitsRemoved') &&
      (await cols('cart')).has('orderedQuantity');
    console.log(
      deployed
        ? 'New columns present: the deploy has run.'
        : 'New columns missing: the deploy has NOT run yet - every approved request so far is an old-code one.',
    );
    // Before the deploy every approval is an old-code one.
    const oldApproval = deployed
      ? `r."isApproved" AND r."unitsRemoved" IS NULL`
      : `r."isApproved"`;

    const show = async (
      title: string,
      why: string,
      sql: string,
      sample?: string,
    ) => {
      console.log(`\n== ${title} ==\n${why}`);
      console.table((await client.query(sql)).rows);
      if (sample) {
        const rows = (await client.query(sample)).rows;
        if (rows.length) {
          console.log('Examples (newest first):');
          console.table(rows);
        }
      }
    };

    const OLD_LINES = `
      SELECT c.id AS "cartId", h.id AS "orderId", h."trackingToken" AS token,
             to_char(h."BuyingDate", 'YYYY-MM-DD') AS ordered, c."ProductName" AS product,
             c."Quantity" AS "qtyNow", c."totalPrice" AS "totalNow",
             count(r.id)::int AS "oldApprovals",
             sum(r.quantity)::int AS "unitsAskedFor"
        FROM "returnORcancel" r
        JOIN cart c ON c.id = r."cartId"
        JOIN "buying-history" h ON h.id = c."historyId"
       WHERE ${oldApproval}
         -- nothing left and ৳0 is already right
         AND NOT (c."Quantity" = 0 AND c."totalPrice" = 0)
       GROUP BY c.id, h.id`;
    await show(
      '1. Lines changed by the OLD approval code (total not lowered)',
      'Their quantity went down but their total did not. Approving more requests on them lowers the quantity only (the total cannot be worked out), unless the last unit goes, which sets the line to ৳0.',
      `SELECT count(*)::int AS lines, count(DISTINCT "orderId")::int AS orders,
              count(*) FILTER (WHERE "unitsAskedFor" <> "oldApprovals")::int AS "askedForMoreThanTakenOff"
         FROM (${OLD_LINES}) t`,
      `SELECT * FROM (${OLD_LINES}) t ORDER BY "orderId" DESC LIMIT 30`,
    );

    const CANCELLED = deployed
      ? `c."totalPrice" <> 0 OR c."Quantity" <> 0`
      : `true`;
    await show(
      '2. Orders cancelled/returned before the deploy, lines still at full total',
      'Shown with their full amount on the order pages; already left out of dashboard sales. New cancels go to ৳0.',
      `SELECT count(DISTINCT h.id)::int AS orders, count(c.id)::int AS lines,
              COALESCE(sum(c."totalPrice"), 0)::int AS "itemsTotal"
         FROM "buying-history" h
         LEFT JOIN "delivery-status" d ON d.id = h."deliveryStatusId"
         JOIN cart c ON c."historyId" = h.id
        WHERE ${FINAL} AND (${CANCELLED})`,
      `SELECT h.id AS "orderId", h."trackingToken" AS token, to_char(h."BuyingDate", 'YYYY-MM-DD') AS ordered,
              d.name AS status, sum(c."totalPrice")::int AS "itemsTotal", h."deliveryFee"
         FROM "buying-history" h
         LEFT JOIN "delivery-status" d ON d.id = h."deliveryStatusId"
         JOIN cart c ON c."historyId" = h.id
        WHERE ${FINAL} AND (${CANCELLED})
        GROUP BY h.id, d.name ORDER BY h.id DESC LIMIT 20`,
    );

    await show(
      '3. Pending requests on cancelled/returned orders',
      'Approving these will be refused ("already cancelled or returned"): the whole order is already back in stock.',
      `SELECT count(*)::int AS pending
         FROM "returnORcancel" r
         JOIN cart c ON c.id = r."cartId"
         JOIN "buying-history" h ON h.id = c."historyId"
         LEFT JOIN "delivery-status" d ON d.id = h."deliveryStatusId"
        WHERE NOT r."isApproved" AND ${FINAL}`,
    );

    await show(
      '4. Order lines without a saved original (ordered before the deploy)',
      'Approving a request on one of these prices the rest per unit from its total: ceil(total x left / ordered).',
      deployed
        ? `SELECT count(*)::int AS lines FROM cart WHERE "isBought" AND "historyId" IS NOT NULL AND "orderedQuantity" IS NULL`
        : `SELECT count(*)::int AS lines FROM cart WHERE "isBought" AND "historyId" IS NOT NULL`,
    );
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(2);
});
