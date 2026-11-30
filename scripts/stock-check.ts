/* Read-only stock check for the oversell fix. Safe to run against production.
 *
 *   npm run stock:check
 *
 * Uses DB_* from .env (override with real env vars). Opens a READ ONLY
 * transaction and does NOT boot the app, so it cannot change anything.
 *
 * Shows how much real data relies on the OLD behaviour, i.e. what the fix
 * would start refusing:
 *   - stock quantity 0 used to mean "not tracked" at checkout (now: sold out)
 *   - a cart line with no matching stock row used to be sold without taking
 *     stock (now: refused) - e.g. a size the chosen category doesn't have
 *   - a cart line with no size used to take stock from size "S" (the first
 *     size row) instead of the product's size-less row
 *   - negative quantities were accepted
 * Plus: orders saved without a payment method (order page crash).
 */
import 'dotenv/config';
import { Client } from 'pg';

// For each cart line: the stock row the NEW code sells from (lowest id),
// or NULL. Mirrors AdminService.findStockRow.
const LINE_STOCK = `
  SELECT c.id AS "cartId", c."isBought", c."historyId", c."productId",
         c."categoryId", NULLIF(TRIM(c.size), '') AS size, c."Quantity" AS qty,
         c.created_at AS "createdAt", s.id AS "stockRowId", s.quantity AS stock
  FROM cart c
  LEFT JOIN LATERAL (
    SELECT s.id, s.quantity FROM product_size_category s
    LEFT JOIN size z ON z.id = s."sizeId"
    WHERE s."productId" = c."productId"
      AND (c."categoryId" IS NULL OR s."categoryId" = c."categoryId")
      AND ((NULLIF(TRIM(c.size), '') IS NULL AND s."sizeId" IS NULL)
           OR z.name = NULLIF(TRIM(c.size), ''))
    ORDER BY s.id LIMIT 1
  ) s ON true`;

const CHECKS: { title: string; why: string; sql: string; sample?: string }[] = [
  {
    title: 'Stock rows',
    why: 'quantity 0 = sold out after the fix (the storefront already shows it that way).',
    sql: `SELECT count(*) AS "rows",
                 count(*) FILTER (WHERE quantity = 0) AS "zero",
                 count(*) FILTER (WHERE quantity < 0) AS "negative",
                 count(*) FILTER (WHERE quantity IS NULL) AS "null",
                 count(*) FILTER (WHERE "sizeId" IS NULL) AS "noSize",
                 count(*) FILTER (WHERE "categoryId" IS NULL) AS "noCategory"
          FROM product_size_category`,
  },
  {
    title: 'Published "in stock" products whose every size is 0',
    why: 'Shown as In stock, but every order for them would now be refused as sold out.',
    sql: `SELECT count(*) AS products FROM product p
          WHERE p.publishable AND p."ifStock"
            AND EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)
            AND NOT EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id AND s.quantity > 0)`,
    sample: `SELECT p.id, p.name FROM product p
          WHERE p.publishable AND p."ifStock"
            AND EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)
            AND NOT EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id AND s.quantity > 0)
          ORDER BY p.id LIMIT 20`,
  },
  {
    title: 'Published "in stock" products with NO stock rows',
    why: 'Orders for these would now be refused ("no longer available").',
    sql: `SELECT count(*) AS products FROM product p
          WHERE p.publishable AND p."ifStock"
            AND NOT EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)`,
    sample: `SELECT p.id, p.name FROM product p
          WHERE p.publishable AND p."ifStock"
            AND NOT EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)
          ORDER BY p.id LIMIT 20`,
  },
  {
    title: 'Open cart lines (last 30 days) the fix would refuse at checkout',
    why: 'Customers with these in their cart would see a message instead of an order.',
    sql: `SELECT count(*) FILTER (WHERE "stockRowId" IS NULL) AS "noStockRow",
                 count(*) FILTER (WHERE "stockRowId" IS NOT NULL AND stock = 0 AND qty > 0) AS "soldOut",
                 count(*) FILTER (WHERE "stockRowId" IS NOT NULL AND stock > 0 AND qty > stock) AS "moreThanStock",
                 count(*) FILTER (WHERE qty < 0) AS "negativeQty",
                 count(*) FILTER (WHERE qty = 0) AS "zeroQty",
                 count(*) FILTER (WHERE qty > 10) AS "moreThan10",
                 count(*) AS "allOpenLines"
          FROM (${LINE_STOCK}) l
          WHERE NOT l."isBought" AND l."createdAt" > now() - interval '30 days'`,
  },
  {
    title: 'Past orders (last 180 days) that sold a line WITHOUT taking stock',
    why: 'No matching stock row (e.g. Women L when Women has no L): the old code sold it untracked.',
    sql: `SELECT count(*) AS lines, count(DISTINCT "historyId") AS orders
          FROM (${LINE_STOCK}) l
          JOIN "buying-history" h ON h.id = l."historyId"
          WHERE l."isBought" AND h."BuyingDate" > now() - interval '180 days' AND l."stockRowId" IS NULL`,
    sample: `SELECT l."historyId" AS "order", l."cartId", l."productId", l."categoryId", l.size, l.qty
          FROM (${LINE_STOCK}) l
          JOIN "buying-history" h ON h.id = l."historyId"
          WHERE l."isBought" AND h."BuyingDate" > now() - interval '180 days' AND l."stockRowId" IS NULL
          ORDER BY l."historyId" DESC LIMIT 20`,
  },
  {
    title: 'Past order lines with no size (last 180 days)',
    why: 'The old code took their stock from size "S" (the first size row), not their own row.',
    sql: `SELECT count(*) AS lines FROM cart c JOIN "buying-history" h ON h.id = c."historyId"
          WHERE c."isBought" AND NULLIF(TRIM(c.size), '') IS NULL
            AND h."BuyingDate" > now() - interval '180 days'`,
  },
  {
    title: 'Past orders with the same size on two lines (last 180 days)',
    why: 'Each line was checked alone, so these may have oversold.',
    sql: `SELECT count(*) AS orders FROM (
            SELECT c."historyId" FROM cart c JOIN "buying-history" h ON h.id = c."historyId"
            WHERE c."isBought" AND h."BuyingDate" > now() - interval '180 days'
            GROUP BY c."historyId", c."productId", c."categoryId", c.size HAVING count(*) > 1) t`,
  },
  {
    title: 'Pending cancel/return requests',
    why: 'Approving now takes the requested units off the line (not always 1) and puts them back in stock - only for orders placed after this deploy.',
    sql: `SELECT count(*) AS pending,
                 count(*) FILTER (WHERE r.quantity > c."Quantity") AS "askMoreThanLine (capped)",
                 count(*) FILTER (WHERE r.quantity < 1) AS "askZeroOrLess (refused)"
          FROM "returnORcancel" r JOIN cart c ON c.id = r."cartId"
          WHERE NOT r."isApproved"`,
  },
  {
    title: 'Payment methods',
    why: 'Checkout saves id 1 (cash on delivery) or 8 (pay at pickup). Missing rows = orders saved with no payment method.',
    sql: `SELECT id, name FROM "payment-method" ORDER BY id`,
  },
  {
    title: 'Orders without a payment method (last 180 days)',
    why: 'These crash the customer order page until the frontend fix is deployed.',
    sql: `SELECT count(*) AS orders FROM "buying-history"
          WHERE "paymentMethodId" IS NULL AND "BuyingDate" > now() - interval '180 days'`,
  },
];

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
    for (const c of CHECKS) {
      console.log(`\n== ${c.title} ==\n${c.why}`);
      console.table((await client.query(c.sql)).rows);
      if (c.sample) {
        const rows = (await client.query(c.sample)).rows;
        if (rows.length) {
          console.log('Examples:');
          console.table(rows);
        }
      }
    }
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(2);
});
