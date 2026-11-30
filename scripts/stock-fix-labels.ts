/* One-off: mark products that can't be bought as "Out of stock".
 *
 *   npm run stock:fix-labels             # dry run: lists them, changes nothing
 *   npm run stock:fix-labels -- --apply  # writes
 *
 * From this deploy on the label follows the stock automatically (an order
 * that takes the last unit turns it off, putting stock back turns it on).
 * Products that sold out BEFORE the deploy still say "In stock" until their
 * stock next changes - this fixes those once.
 *
 * Turned off (only products currently marked in stock):
 *   - every size at 0
 *   - no stock rows at all (checkout refuses these: "no longer available")
 * Never turns anything ON.
 *
 * Uses DB_* from .env (override with real env vars). Does not boot the app.
 */
import 'dotenv/config';
import { Client } from 'pg';

const APPLY = process.argv.includes('--apply');

const CANDIDATES = `
  SELECT p.id, p.name, p.publishable,
         CASE WHEN EXISTS (SELECT 1 FROM product_size_category s WHERE s."productId" = p.id)
              THEN 'every size 0' ELSE 'no stock rows' END AS reason
  FROM product p
  WHERE p."ifStock"
    AND NOT EXISTS (SELECT 1 FROM product_size_category s
                     WHERE s."productId" = p.id AND s.quantity > 0)`;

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
    await client.query('BEGIN');
    // Same lock an order takes, so a sale or restock can't slip in between
    // the list and the update.
    await client.query('LOCK TABLE product_size_category IN SHARE MODE');
    const rows = (await client.query(`${CANDIDATES} ORDER BY p.id`)).rows;
    console.log(
      `\nDatabase: ${process.env.DB_NAME} @ ${process.env.DB_HOST} - ${
        APPLY ? 'APPLYING' : 'dry run (add -- --apply to write)'
      }`,
    );
    console.log(`${rows.length} product(s) marked "In stock" that can't be bought:`);
    if (rows.length) console.table(rows);

    if (APPLY && rows.length) {
      const res = await client.query(
        `UPDATE product SET "ifStock" = false WHERE id = ANY($1::int[])`,
        [rows.map((r) => r.id)],
      );
      await client.query('COMMIT');
      console.log(`Marked ${res.rowCount} product(s) "Out of stock".`);
    } else {
      await client.query('ROLLBACK');
      if (!APPLY) console.log('Nothing changed.');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(2);
});
