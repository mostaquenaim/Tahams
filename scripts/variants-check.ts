/* Read-only product-variants check. Safe to run against production.
 *
 *   npm run variants:check
 *
 * Uses DB_* from .env (override any with real env vars). Opens a READ ONLY
 * transaction, so it cannot change anything even by mistake. Does NOT boot
 * the Nest app (booting would run `synchronize` and create tables).
 *
 * Before deploying phase 1: prints the shape of today's stock data.
 * After deploying: also verifies product_variant mirrors
 * product_size_category exactly. Exit code 1 if the mirror is wrong.
 */
import 'dotenv/config';
import { Client } from 'pg';
import { checkDataShape, checkMirror } from '../src/Variants/variant-check';

async function run() {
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

    const shape = await checkDataShape(q);
    console.log(`\nDatabase: ${process.env.DB_NAME} @ ${process.env.DB_HOST}`);
    console.log('\n== Stock data shape (product_size_category) ==');
    const { duplicateKeys, ...counts } = shape;
    console.table(counts);
    if (duplicateKeys.length) {
      console.log(
        `\n${duplicateKeys.length} duplicate (product, category, size) keys. The variant copies the lowest-id row; the old code reads one of them arbitrarily. Worth cleaning up in admin:`,
      );
      console.table(duplicateKeys.slice(0, 50));
    }

    const mirror = await checkMirror(q);
    console.log('\n== Variant mirror ==');
    if (!mirror.variantTablesExist) {
      console.log(
        'Variant tables do not exist yet (phase 1 not deployed). Nothing else to check.',
      );
    } else {
      console.table({
        variantRows: mirror.variantRows,
        colorRows: mirror.colorRows,
        missing: mirror.missing.length,
        extra: mirror.extra.length,
        stockMismatch: mirror.stockMismatch.length,
        colorMismatch: mirror.colorMismatch.length,
      });
      for (const k of [
        'missing',
        'extra',
        'stockMismatch',
        'colorMismatch',
      ] as const) {
        if (mirror[k].length) {
          console.log(`\n${k} (first 50):`);
          console.table(mirror[k].slice(0, 50));
        }
      }
      if (mirror.ok) {
        console.log(
          '\nOK: every stock row has exactly one matching variant with the same stock.',
        );
      } else {
        console.log(
          '\nMISMATCH. A restart of the app re-syncs every product; if it persists, check the app log for "VariantSync" errors.',
        );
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
