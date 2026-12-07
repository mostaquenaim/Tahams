/* Read-only product-variants check. Safe to run against production.
 *
 *   npm run variants:check
 *   npm run variants:check -- --csv recount.csv
 *
 * Uses DB_* from .env (override any with real env vars). Opens a READ ONLY
 * transaction, so it cannot change anything even by mistake. Does NOT boot
 * the Nest app (booting would run `synchronize` and the migration).
 *
 * BEFORE deploying phase 2: prints exactly what the start-up migration will
 * do (same planner): how many products, the sizes whose copies in different
 * product types differ (they take the lowest), products that become sold
 * out, and how many cart/order lines get linked. --csv writes the differing
 * sizes to a file, for staff to recount.
 *
 * AFTER deploying: verifies the phase-2 shape. Exit code 1 if anything is
 * wrong.
 */
import 'dotenv/config';
import * as fs from 'fs';
import { Client } from 'pg';
import {
  checkDataShape,
  checkVariants,
  previewMigration,
} from '../src/Variants/variant-check';

const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function run() {
  const csvIdx = process.argv.indexOf('--csv');
  const csvPath = csvIdx > -1 ? process.argv[csvIdx + 1] : null;

  const client = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
  await client.connect();
  const q = async (sql: string, params?: any[]) =>
    (await client.query(sql, params)).rows;
  let exitCode = 0;
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    console.log(`\nDatabase: ${process.env.DB_NAME} @ ${process.env.DB_HOST}`);

    console.log('\n== Old stock rows (product_size_category) ==');
    console.table(await checkDataShape(q));

    const p = await previewMigration(q);
    console.log('\n== Phase-2 migration (what the next start-up does) ==');
    if (!p.needed) {
      console.log('Nothing to migrate: every product already shares its stock.');
    } else {
      const { differingSizes, productsBecomingSoldOut, ...counts } = p;
      console.table({
        ...counts,
        differingSizes: differingSizes.length,
        productsBecomingSoldOut: productsBecomingSoldOut.length,
      });
      console.log(
        `\nStock units: ${p.stockUnitsToday} counted today (copies in each type counted again) -> ${p.stockUnitsAfter} shared.`,
      );
      if (productsBecomingSoldOut.length) {
        console.log('\nProducts that will show as sold out (their lowest copy is 0):');
        console.table(productsBecomingSoldOut);
      }
      if (differingSizes.length) {
        console.log(
          `\n${differingSizes.length} sizes have different numbers in different types; each takes the LOWEST. First 40:`,
        );
        console.table(differingSizes.slice(0, 40));
        if (csvPath) {
          const lines = [
            'productId,product,size,stock per type today,shared stock after',
            ...differingSizes.map((d) =>
              [d.productId, d.product, d.size, d.copies, d.newStock]
                .map(csvCell)
                .join(','),
            ),
          ];
          fs.writeFileSync(csvPath, lines.join('\n') + '\n', 'utf8');
          console.log(`\nAll ${differingSizes.length} written to ${csvPath}`);
        } else {
          console.log('\nAdd -- --csv recount.csv to write all of them to a file.');
        }
      }
      const unmatchedOpen = p.openCartLines - p.openCartLinesMatched;
      const unmatchedOrders =
        p.orderLinesWithStockTaken - p.orderLinesWithStockTakenMatched;
      if (unmatchedOpen || unmatchedOrders) {
        console.log(
          `\nNot linked (same as today: their size is no longer sold): ${unmatchedOpen} cart lines (checkout will say "no longer available"), ${unmatchedOrders} order lines (a cancel/return will not put their stock back).`,
        );
      }
    }

    const v = await checkVariants(q);
    console.log('\n== Phase-2 shape ==');
    if (!v.phase2Schema) {
      console.log('Phase 2 is not deployed yet. Nothing else to check.');
    } else {
      const {
        productsWithoutColour,
        duplicateVariants,
        stockRowMismatch,
        productColourMismatch,
        sizesWithoutVariant,
        productSummaryMismatch,
        ...rest
      } = v;
      console.table({
        ...rest,
        productsWithoutColour: productsWithoutColour.length,
        duplicateVariants: duplicateVariants.length,
        stockRowMismatch: stockRowMismatch.length,
        productColourMismatch: productColourMismatch.length,
        sizesWithoutVariant: sizesWithoutVariant.length,
        productSummaryMismatch: productSummaryMismatch.length,
      });
      for (const [k, list] of Object.entries({
        productsWithoutColour,
        duplicateVariants,
        stockRowMismatch,
        productColourMismatch,
        sizesWithoutVariant,
        productSummaryMismatch,
      })) {
        if ((list as unknown[]).length) {
          console.log(`\n${k} (first 50):`);
          console.table((list as unknown[]).slice(0, 50));
        }
      }
      if (v.ok) {
        console.log('\nOK: stock is shared per colour and size, and the old rows show the same numbers.');
      } else {
        console.log('\nPROBLEM: see the lists above. Check the app log for "VariantStock".');
        exitCode = 1;
      }
    }
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
  process.exit(exitCode);
}

run().catch((err) => {
  console.error(err);
  process.exit(2);
});
