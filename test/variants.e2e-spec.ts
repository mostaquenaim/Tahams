/* Product variants, phase 2: shared stock per colour x size.
 *
 * Boots the real app against a THROWAWAY Postgres database and checks:
 *   - the schema (keys, delete rules);
 *   - the one-time migration from the phase-1 shape (what production has
 *     today): lowest copy wins, differing sizes reported, lines linked, old
 *     rows show the shared number, sold-out products switched off - and
 *     that the read-only preview run before deploying predicts exactly
 *     that; idempotency; a failing migration changes nothing and pauses
 *     ordering (503) instead of selling from half-migrated data;
 *   - on-demand conversion (ensureShared), also under concurrency;
 *   - the old admin forms (add / edit product, inventory page) on shared
 *     stock, including the conflict rule;
 *   - colours: add-to-cart by colour / variantId, stock per colour, price
 *     per size at checkout, retired sizes, cancel puts stock back to the
 *     right colour;
 *   - after every step: checkVariants (the same read-only check that runs
 *     on production after deploying) stays ok.
 *
 * Database: <DB_NAME from .env>_variants_e2e (or VARIANTS_E2E_DB_NAME). It is
 * created if missing and WIPED at the start of every run. Refuses to run
 * against a name not ending in _e2e / _test, or a non-local host.
 *
 *   npm run test:variants
 */
import 'reflect-metadata';
import { join } from 'path';
import * as fs from 'fs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import * as dotenv from 'dotenv';
import { Client } from 'pg';
import * as sharp from 'sharp';

import { checkVariants, previewMigration } from 'src/Variants/variant-check';
import type { AdminService as AdminServiceType } from 'src/Admin/Services/admin.service';
import type { VariantStockService as StockType } from 'src/Variants/variant-stock.service';
import type { AttributesService as AttributesType } from 'src/Admin/attributes/attributes.service';

jest.setTimeout(5 * 60 * 1000);

const envFile =
  dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.VARIANTS_E2E_DB_NAME || `${BASE_DB}_variants_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB)) {
  throw new Error(
    `Refusing to run: test database "${TEST_DB}" must end in _e2e or _test`,
  );
}
if (TEST_DB === BASE_DB)
  throw new Error('Refusing to run: test database equals the app database');
if (!['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST))) {
  throw new Error(`Refusing to run against non-local DB host "${DB_HOST}"`);
}
// Before AppModule is imported (ConfigModule never overrides process.env).
process.env.DB_NAME = TEST_DB;

const pgConfig = (database: string) => ({
  host: DB_HOST,
  port: DB_PORT,
  user: DB_USERNAME,
  password: DB_PASSWORD,
  database,
});

async function resetTestDatabase() {
  const admin = new Client(pgConfig(BASE_DB));
  await admin.connect();
  const exists = await admin.query(
    'SELECT 1 FROM pg_database WHERE datname = $1',
    [TEST_DB],
  );
  if (!exists.rowCount)
    await admin.query(`CREATE DATABASE "${TEST_DB.replace(/"/g, '')}"`);
  await admin.end();
  const db = new Client(pgConfig(TEST_DB));
  await db.connect();
  await db.query('DROP SCHEMA public CASCADE');
  await db.query('CREATE SCHEMA public');
  await db.end();
}

let app: INestApplication;
let ds: DataSource;
let admin: AdminServiceType;
let attributes: AttributesType;
let stock: StockType;
const q = (sql: string, params?: any[]) => ds.query(sql, params);

// seed ids
let men: number; // sub-sub-category "Men"
let women: number; // sub-sub-category "Women"
const size: Record<string, number> = {};
const color: Record<string, { id: number; name: string; code: string }> = {};

// image for createNewProduct (it makes a thumbnail with sharp)
const UPLOADS = join(process.cwd(), 'uploads');
const createdFiles: string[] = [];
const uploadsExisted = fs.existsSync(UPLOADS);

async function makeImage(): Promise<string> {
  if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });
  const name = `e2e-variants-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
  await sharp({
    create: { width: 4, height: 4, channels: 3, background: '#888' },
  })
    .png()
    .toFile(join(UPLOADS, name));
  createdFiles.push(join(UPLOADS, name));
  createdFiles.push(join(UPLOADS, 'thumb', name.replace(/\.png$/, '.webp')));
  createdFiles.push(join(UPLOADS, 'side-thumb', name.replace(/\.png$/, '.webp')));
  return name;
}

// catsInfo as the old admin form sends it: [catId, [sizeId, qty], ..., catId]
type Spec = [number, [string | null, number][]][];
const catsInfo = (spec: Spec) =>
  JSON.stringify(
    spec.flatMap(([cat, sizes]) => [
      cat,
      ...sizes.map(([s, n]) => [s === null ? null : size[s], n]),
    ]),
  );

async function expectVariantsOk() {
  const r = await checkVariants(q);
  expect({
    phase1RowsLeft: r.phase1RowsLeft,
    productsWithoutColour: r.productsWithoutColour,
    duplicateVariants: r.duplicateVariants,
    stockRowMismatch: r.stockRowMismatch,
    productColourMismatch: r.productColourMismatch,
    sizesWithoutVariant: r.sizesWithoutVariant,
    productSummaryMismatch: r.productSummaryMismatch,
    negativeStock: r.negativeStock,
  }).toEqual({
    phase1RowsLeft: 0,
    productsWithoutColour: [],
    duplicateVariants: [],
    stockRowMismatch: [],
    productColourMismatch: [],
    sizesWithoutVariant: [],
    productSummaryMismatch: [],
    negativeStock: 0,
  });
  expect(r.ok).toBe(true);
}

// [colour name, size, stock, retired] in colour order, then size name
const variantsOf = async (productId: number, { retired = false } = {}) =>
  (
    await q(
      `SELECT v.id, c.name AS colour, s.name AS size, v.stock, v.retired,
              v."categoryId", v."priceOverride"
         FROM product_variant v
         JOIN product_color pc ON pc.id = v."productColorId"
         LEFT JOIN colors c ON c.id = pc."colorId"
         LEFT JOIN size s ON s.id = v."sizeId"
        WHERE v."productId" = $1 ${retired ? '' : 'AND NOT v.retired'}
        ORDER BY pc."sortOrder", pc.id, s.name NULLS FIRST`,
      [productId],
    )
  ).map((r) => ({ ...r, stock: Number(r.stock) }));
const grid = async (productId: number) =>
  (await variantsOf(productId)).map((v) => [v.colour, v.size, v.stock]);

// old rows: [type, size, quantity] by id
const stockRows = async (productId: number) =>
  (
    await q(
      `SELECT "categoryId", s.name AS size, quantity FROM product_size_category p
         LEFT JOIN size s ON s.id = p."sizeId"
        WHERE "productId" = $1 ORDER BY p.id`,
      [productId],
    )
  ).map((r) => [r.categoryId === men ? 'men' : 'women', r.size, r.quantity]);

const ifStockOf = async (productId: number) =>
  (await q(`SELECT "ifStock" FROM product WHERE id = $1`, [productId]))[0]
    .ifStock;

let n = 0;
async function newProduct(colorName: string | null, spec: Spec, extra = {}) {
  n += 1;
  return admin.createNewProduct({
    name: `E2E Tee ${n}`,
    serialNo: `E2E-${n}`,
    description: 'e2e',
    color: colorName,
    catsInfo: catsInfo(spec),
    filename: await makeImage(),
    sellingPrice: 1000,
    discountPercentage: 0,
    vatPercentage: 0,
    publishable: true,
    ...extra,
  }) as Promise<any>;
}

const editProduct = (productId: number, spec: Spec, extra = {}) =>
  admin.updateProduct(
    productId,
    { catsInfo: catsInfo(spec), ifStock: 'true', ...extra },
    null,
  );

/**
 * A product exactly as production has it before phase 2: product row, old
 * stock rows, one colour row and the phase-1 mirror (one variant per old
 * row, category set). Written straight into the database.
 */
async function phase1Product(
  colorName: string | null,
  rows: [number, string | null, number][],
  { ifStock = true } = {},
) {
  n += 1;
  const colorId = colorName ? color[colorName].id : null;
  const [p] = await q(
    `INSERT INTO product (name, "serialNo", description, "productId", "colorId", "sellingPrice", "ifStock", publishable)
     VALUES ($1, $2, 'legacy', $3, $4, 900, $5, true) RETURNING id`,
    [`Legacy ${n}`, `L-${n}`, `legacy-${n}`, colorId, ifStock],
  );
  const [pc] = await q(
    `INSERT INTO product_color ("productId", "colorId", "sortOrder") VALUES ($1, $2, 0) RETURNING id`,
    [p.id, colorId],
  );
  for (const [cat, s, qty] of rows) {
    await q(
      `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity) VALUES ($1, $2, $3, $4)`,
      [p.id, cat, s === null ? null : size[s], qty],
    );
    // phase 1 mirrored one variant per (type, size); duplicates only once
    await q(
      `INSERT INTO product_variant ("productId", "productColorId", "categoryId", "sizeId", stock)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [p.id, pc.id, cat, s === null ? null : size[s], qty],
    );
  }
  return { id: Number(p.id), slug: `legacy-${n}` };
}

async function rawCartLine(
  productId: number,
  sizeName: string | null,
  { bought = false, stockTaken = null as number | null, qty = 1 } = {},
) {
  const [c] = await q(
    `INSERT INTO cart ("uniqueId", "productId", size, "Quantity", "ProductName", "isBought", "stockTakenQuantity")
     VALUES (gen_random_uuid()::text, $1, $2, $3, 'Legacy', $4, $5) RETURNING id`,
    [productId, sizeName, qty, bought, stockTaken],
  );
  return Number(c.id);
}
const variantOfLine = async (cartId: number) =>
  (await q(`SELECT "variantId" FROM cart WHERE id = $1`, [cartId]))[0]
    .variantId;

const slugOf = async (productId: number) =>
  (await q(`SELECT "productId" FROM product WHERE id = $1`, [productId]))[0]
    .productId;

let shopper = 0;
const newShopper = () => `e2e-variants-${++shopper}@test.local`;

async function addToCart(productId: number, body: Record<string, any>) {
  const c: any = await admin.createNewCart({
    productId: await slugOf(productId),
    Quantity: 1,
    customerEmail: newShopper(),
    ...body,
  });
  return c;
}

const placeOrder = (carts: number[]) =>
  admin.createNewBuy({
    carts,
    fullName: 'E2E Shopper',
    phone_no: '01712345678',
    address: 'Road 1',
    region: 'Dhaka',
    city: 'Dhaka - North',
    isPickup: true,
    pickupCenter: 'Showroom',
    deliveryFee: 0,
    paymentMethodId: 8,
  }) as Promise<any>;

const cancel = (token: string) =>
  admin.updateBuyingHistoryStatusByToken(token, {
    dateKey: 'cancelDate',
    statusName: 'Cancelled',
    cancelDate: new Date().toISOString(),
  });

/** Adds a second colour (as the phase-4 form will) straight into the DB. */
async function addColour(
  productId: number,
  colorName: string,
  sizes: [string, number][],
) {
  const [pc] = await q(
    `INSERT INTO product_color ("productId", "colorId", "sortOrder") VALUES ($1, $2, 1) RETURNING id`,
    [productId, color[colorName].id],
  );
  for (const [s, qty] of sizes) {
    await q(
      `INSERT INTO product_variant ("productId", "productColorId", "sizeId", stock) VALUES ($1, $2, $3, $4)`,
      [productId, pc.id, size[s], qty],
    );
  }
  await stock.deriveStockRows(ds.manager, [productId]);
  await admin.refreshProductSummary(ds.manager, [productId]);
  return Number(pc.id);
}
const variantId = async (productId: number, colour: string, s: string) =>
  (await variantsOf(productId, { retired: true })).find(
    (v) => v.colour === colour && v.size === s,
  )?.id;

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const { AdminService } = await import('src/Admin/Services/admin.service');
  const { AttributesService } = await import('src/Admin/attributes/attributes.service');
  const { VariantStockService } = await import(
    'src/Variants/variant-stock.service'
  );

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = moduleRef.createNestApplication({ logger: ['error'] });
  app.setGlobalPrefix('api');
  await app.init();

  ds = app.get(DataSource);
  const [{ current_database }] = await q('SELECT current_database()');
  if (current_database !== TEST_DB)
    throw new Error(
      `Connected to "${current_database}", expected "${TEST_DB}"`,
    );

  admin = app.get(AdminService, { strict: false });
  attributes = app.get(AttributesService, { strict: false });
  stock = app.get(VariantStockService, { strict: false });
  expect(stock.isReady).toBe(true);

  // ---- seed ----
  const [cat] = await q(
    `INSERT INTO category (name, "isGenderVaried") VALUES ('T-Shirt', true) RETURNING id`,
  );
  const [sub] = await q(
    `INSERT INTO "sub-category" (name, "categoryId") VALUES ('Regular', $1) RETURNING id`,
    [cat.id],
  );
  [{ id: men }] = await q(
    `INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Men', $1) RETURNING id`,
    [sub.id],
  );
  [{ id: women }] = await q(
    `INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Women', $1) RETURNING id`,
    [sub.id],
  );
  for (const s of ['S', 'M', 'L', 'XL']) {
    [{ id: size[s] }] = await q(
      `INSERT INTO size (name) VALUES ($1) RETURNING id`,
      [s],
    );
  }
  for (const [name, code] of [
    ['Red', '#f00'],
    ['Blue', '#00f'],
  ]) {
    const [row] = await q(
      `INSERT INTO colors (name, "colorCode") VALUES ($1, $2) RETURNING id`,
      [name, code],
    );
    color[name] = { id: row.id, name, code };
  }
  await q(
    `INSERT INTO "delivery-status" (id, name) VALUES (1, 'Pending'), (7, 'Cancelled')`,
  );
  await q(
    `INSERT INTO "payment-method" (id, name) VALUES (1, 'Cash on delivery'), (8, 'Pay at pickup')`,
  );
});

afterAll(async () => {
  await app?.close();
  for (const f of createdFiles) fs.rmSync(f, { force: true });
  for (const dir of ['thumb', 'side-thumb']) {
    const d = join(UPLOADS, dir);
    if (fs.existsSync(d) && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
  }
  if (
    !uploadsExisted &&
    fs.existsSync(UPLOADS) &&
    fs.readdirSync(UPLOADS).length === 0
  )
    fs.rmdirSync(UPLOADS);
});

/* ================================================================== */

describe('schema', () => {
  it('delete rules: a product delete takes its variants; a colour in use cannot be deleted', async () => {
    const fks = await q(`
      SELECT tc.table_name, kcu.column_name, rc.delete_rule
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
      JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND (tc.table_name IN ('product_variant', 'product_color')
             OR (tc.table_name = 'cart' AND kcu.column_name = 'variantId'))
      ORDER BY 1, 2`);
    expect(fks).toEqual([
      { table_name: 'cart', column_name: 'variantId', delete_rule: 'SET NULL' },
      { table_name: 'product_color', column_name: 'colorId', delete_rule: 'RESTRICT' },
      { table_name: 'product_color', column_name: 'productId', delete_rule: 'CASCADE' },
      { table_name: 'product_variant', column_name: 'categoryId', delete_rule: 'CASCADE' },
      { table_name: 'product_variant', column_name: 'productColorId', delete_rule: 'CASCADE' },
      { table_name: 'product_variant', column_name: 'productId', delete_rule: 'CASCADE' },
      { table_name: 'product_variant', column_name: 'sizeId', delete_rule: 'CASCADE' },
    ]);
  });

  it('one variant per colour and size, also without a size (partial unique indexes)', async () => {
    const idx = await q(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'product_variant' AND indexname LIKE 'UQ_product_variant_colour%' ORDER BY 1`,
    );
    expect(idx.map((i) => i.indexname)).toEqual([
      'UQ_product_variant_colour_nosize',
      'UQ_product_variant_colour_size',
    ]);
    expect(idx[0].indexdef).toMatch(/WHERE.*"categoryId" IS NULL.*"sizeId" IS NULL/);
    expect(idx[1].indexdef).toMatch(/WHERE.*"categoryId" IS NULL.*"sizeId" IS NOT NULL/);

    const p = await newProduct('Red', [[men, [['S', 1]]]]);
    const [v] = await variantsOf(p.id);
    const [{ productColorId }] = await q(
      `SELECT "productColorId" FROM product_variant WHERE id = $1`,
      [v.id],
    );
    await expect(
      q(
        `INSERT INTO product_variant ("productId", "productColorId", "sizeId", stock) VALUES ($1, $2, $3, 1)`,
        [p.id, productColorId, size.S],
      ),
    ).rejects.toThrow(/unique/i);
    await q(
      `INSERT INTO product_variant ("productId", "productColorId", "sizeId", stock) VALUES ($1, $2, NULL, 0)`,
      [p.id, productColorId],
    );
    await expect(
      q(
        `INSERT INTO product_variant ("productId", "productColorId", "sizeId", stock) VALUES ($1, $2, NULL, 0)`,
        [p.id, productColorId],
      ),
    ).rejects.toThrow(/unique/i);
    await q(
      `DELETE FROM product_variant WHERE "productColorId" = $1 AND "sizeId" IS NULL`,
      [productColorId],
    );
  });

  it('deleting a colour some product is sold in is refused (its stock stays)', async () => {
    const [blue2] = await q(
      `INSERT INTO colors (name, "colorCode") VALUES ('Teal', '#0ff') RETURNING id`,
    );
    const p = await newProduct('Red', [[men, [['S', 2]]]]);
    await q(
      `INSERT INTO product_color ("productId", "colorId", "sortOrder") VALUES ($1, $2, 1)`,
      [p.id, blue2.id],
    );
    await expect(q(`DELETE FROM colors WHERE id = $1`, [blue2.id])).rejects.toThrow(
      /foreign key/i,
    );
    await q(`DELETE FROM product_color WHERE "colorId" = $1`, [blue2.id]);
    await q(`DELETE FROM colors WHERE id = $1`, [blue2.id]);
  });
});

/* ================================================================== */

describe('migration from the phase-1 shape (what production has today)', () => {
  let A: { id: number; slug: string };
  let B: { id: number; slug: string };
  let C: { id: number; slug: string };
  let D: { id: number; slug: string };
  const lines: Record<string, number> = {};

  beforeAll(async () => {
    // A: copies per type that drifted (M: 6 / 3), a size only in Men, a
    //    size-less 0 row that only lists it in Women, a duplicate row.
    A = await phase1Product('Red', [
      [men, 'S', 5],
      [women, 'S', 5],
      [men, 'M', 6],
      [women, 'M', 3],
      [men, 'L', 2],
      [women, null, 0],
      [men, 'L', 4], // duplicate (type, size) row: counts as a copy
    ]);
    // B: no colour, "in stock", only stock is in one copy -> sold out
    B = await phase1Product(null, [
      [men, 'S', 1],
      [women, 'S', 0],
    ]);
    // C: no sizes at all
    C = await phase1Product('Blue', [
      [men, null, 4],
      [women, null, 7],
    ]);
    // D: a size-less row WITH stock next to a sized one
    D = await phase1Product('Red', [
      [men, 'S', 2],
      [women, null, 3],
    ]);
    lines.openM = await rawCartLine(A.id, 'M');
    lines.openXL = await rawCartLine(A.id, 'XL'); // A has no XL
    lines.boughtS = await rawCartLine(A.id, ' S ', { bought: true, stockTaken: 1 });
    lines.openC = await rawCartLine(C.id, '');
    lines.openD = await rawCartLine(D.id, null);
    lines.boughtOld = await rawCartLine(A.id, 'S', { bought: true }); // before stock tracking
  });

  it('the read-only preview predicts the migration', async () => {
    const before = JSON.stringify(
      await q(`SELECT * FROM product_variant ORDER BY id`),
    );
    const pv = await previewMigration(q);
    // and changed nothing
    expect(JSON.stringify(await q(`SELECT * FROM product_variant ORDER BY id`))).toBe(
      before,
    );

    expect(pv.needed).toBe(true);
    expect(pv.productsToMigrate).toBe(4);
    // A: S, M, L   B: S   C: (none)   D: (none), S
    expect(pv.variantsToCreate).toBe(3 + 1 + 1 + 2);
    expect(pv.stockUnitsToday).toBe(25 + 1 + 11 + 5);
    expect(pv.stockUnitsAfter).toBe(5 + 3 + 2 + 0 + 4 + 5);
    expect(
      pv.differingSizes.map((d) => [d.productId, d.size, d.newStock]),
    ).toEqual([
      [A.id, 'M', 3],
      [A.id, 'L', 2],
      [B.id, 'S', 0],
      [C.id, '(no size)', 4],
    ]);
    expect(pv.differingSizes[0].copies).toMatch(/=6; .*=3$/);
    expect(pv.productsBecomingSoldOut.map((p) => p.productId)).toEqual([B.id]);
    expect([pv.openCartLines, pv.openCartLinesMatched]).toEqual([4, 3]);
    expect([pv.orderLinesWithStockTaken, pv.orderLinesWithStockTakenMatched]).toEqual([
      1, 1,
    ]);
  });

  it('migrates: lowest copy, differing sizes reported, lines linked, old rows show the shared number', async () => {
    const r = await stock.migrate();
    expect(r.productsMigrated).toBe(4);
    expect(r.variantsCreated).toBe(7);
    expect(r.productsNowSoldOut).toEqual([B.id]);
    expect(
      r.differing.map((d) => [d.productId, d.sizes.map((s) => s.copies)]),
    ).toEqual([
      [A.id, [[6, 3], [2, 4]]],
      [B.id, [[1, 0]]],
      [C.id, [[4, 7]]],
    ]);

    expect(await grid(A.id)).toEqual([
      ['Red', 'L', 2],
      ['Red', 'M', 3],
      ['Red', 'S', 5],
    ]);
    expect(await stockRows(A.id)).toEqual([
      ['men', 'S', 5],
      ['women', 'S', 5],
      ['men', 'M', 3],
      ['women', 'M', 3],
      ['men', 'L', 2],
      ['women', null, 0],
      ['men', 'L', 2],
    ]);
    expect(await grid(B.id)).toEqual([[null, 'S', 0]]);
    expect(await ifStockOf(B.id)).toBe(false);
    expect(await ifStockOf(A.id)).toBe(true);
    expect(await grid(C.id)).toEqual([['Blue', null, 4]]);
    expect(await stockRows(C.id)).toEqual([
      ['men', null, 4],
      ['women', null, 4],
    ]);
    expect(await grid(D.id)).toEqual([
      ['Red', null, 3],
      ['Red', 'S', 2],
    ]);
    expect(await stockRows(D.id)).toEqual([
      ['men', 'S', 2],
      ['women', null, 3],
    ]);

    const idOf = async (p: number, s: string | null) =>
      (await variantsOf(p)).find((v) => v.size === s)?.id;
    expect(await variantOfLine(lines.openM)).toBe(await idOf(A.id, 'M'));
    expect(await variantOfLine(lines.openXL)).toBeNull();
    expect(await variantOfLine(lines.boughtS)).toBe(await idOf(A.id, 'S'));
    expect(await variantOfLine(lines.openC)).toBe(await idOf(C.id, null));
    expect(await variantOfLine(lines.openD)).toBe(await idOf(D.id, null));

    // no phase-1 rows left
    expect(
      await q(`SELECT id FROM product_variant WHERE "categoryId" IS NOT NULL`),
    ).toEqual([]);
    await expectVariantsOk();
  });

  it('is idempotent: a second run (next boot) changes nothing; the preview says nothing to do', async () => {
    const before = JSON.stringify([
      await q(`SELECT * FROM product_variant ORDER BY id`),
      await q(`SELECT id, quantity FROM product_size_category ORDER BY id`),
      await q(`SELECT id, "variantId" FROM cart ORDER BY id`),
    ]);
    const r = await stock.migrate();
    expect(r).toMatchObject({
      productsMigrated: 0,
      colorsCreated: 0,
      linesLinked: 0,
      stockRowsUpdated: 0,
    });
    expect(
      JSON.stringify([
        await q(`SELECT * FROM product_variant ORDER BY id`),
        await q(`SELECT id, quantity FROM product_size_category ORDER BY id`),
        await q(`SELECT id, "variantId" FROM cart ORDER BY id`),
      ]),
    ).toBe(before);
    expect((await previewMigration(q)).needed).toBe(false);
  });

  it('boot backfills a stale card summary (new colourIds column) and reports it', async () => {
    await q(`UPDATE product SET "colourIds" = '{}', "colourCount" = 1 WHERE id = $1`, [A.id]);
    const r = await stock.migrate();
    expect(r.summariesUpdated).toBeGreaterThanOrEqual(1);
    const [row] = await q(
      `SELECT "colourCount", "colourIds" FROM product WHERE id = $1`,
      [A.id],
    );
    expect(row).toEqual({ colourCount: 1, colourIds: [color.Red.id] });
    // and again: nothing left to write
    expect((await stock.migrate()).summariesUpdated).toBe(0);
    await expectVariantsOk();
  });

  it('the shared stock sells across types: Men S takes from Women S too', async () => {
    const c = await addToCart(A.id, { category: men, size: 'S', Quantity: 4 });
    await placeOrder([c.id]);
    expect(await stockRows(A.id)).toEqual(
      expect.arrayContaining([
        ['men', 'S', 1],
        ['women', 'S', 1],
      ]),
    );
    // refused already when added (the shared size has 1 left)
    await expect(
      addToCart(A.id, { category: women, size: 'S', Quantity: 2 }),
    ).rejects.toThrow(/only 1 left/i);
    const w = await addToCart(A.id, { category: women, size: 'S', Quantity: 1 });
    await placeOrder([w.id]);
    expect(await stockRows(A.id)).toEqual(
      expect.arrayContaining([['women', 'S', 0]]),
    );
    await expectVariantsOk();
  });

  it('a linked open cart line from before the deploy can be ordered and cancelled', async () => {
    // lines.openM: Quantity 1, no category (old line)
    const order = await placeOrder([lines.openM]);
    expect((await grid(A.id)).find((v) => v[1] === 'M')[2]).toBe(2);
    await cancel(order.trackingToken);
    expect((await grid(A.id)).find((v) => v[1] === 'M')[2]).toBe(3);
    await expectVariantsOk();
  });

  it('an order placed before the deploy puts its stock back into the shared size on cancel', async () => {
    // A real pre-deploy order, then its line is made to look like phase 1
    // left it (no variant).
    const P = await phase1Product('Red', [
      [men, 'S', 4],
      [women, 'S', 4],
    ]);
    const c = await addToCart(P.id, { category: women, size: 'S', Quantity: 2 });
    const order = await placeOrder([c.id]);
    expect(await grid(P.id)).toEqual([['Red', 'S', 2]]);
    await q(`UPDATE cart SET "variantId" = NULL WHERE id = $1`, [c.id]);
    await cancel(order.trackingToken);
    expect(await grid(P.id)).toEqual([['Red', 'S', 4]]);
    await expectVariantsOk();
  });
});

describe('a migration that fails changes nothing and pauses ordering', () => {
  afterEach(async () => {
    await q(`DROP TRIGGER IF EXISTS e2e_fail ON product_variant`);
    await q(`DROP FUNCTION IF EXISTS e2e_fail()`);
  });

  it('rolls back completely, answers 503, and the next boot finishes it', async () => {
    const P = await phase1Product('Red', [
      [men, 'S', 6],
      [women, 'S', 4],
    ]);
    const before = JSON.stringify([
      await q(`SELECT * FROM product_variant WHERE "productId" = $1 ORDER BY id`, [P.id]),
      await q(`SELECT * FROM product_size_category WHERE "productId" = $1 ORDER BY id`, [P.id]),
    ]);
    await q(`CREATE FUNCTION e2e_fail() RETURNS trigger AS $$
               BEGIN RAISE EXCEPTION 'e2e: disk full'; END $$ LANGUAGE plpgsql`);
    await q(`CREATE TRIGGER e2e_fail BEFORE INSERT ON product_variant
               FOR EACH ROW EXECUTE FUNCTION e2e_fail()`);

    await stock.onModuleInit(); // a boot
    expect(stock.isReady).toBe(false);
    expect(
      JSON.stringify([
        await q(`SELECT * FROM product_variant WHERE "productId" = $1 ORDER BY id`, [P.id]),
        await q(`SELECT * FROM product_size_category WHERE "productId" = $1 ORDER BY id`, [P.id]),
      ]),
    ).toBe(before);
    await expect(
      addToCart(P.id, { category: men, size: 'S' }),
    ).rejects.toMatchObject({ status: 503 });
    await expect(placeOrder([1])).rejects.toMatchObject({ status: 503 });
    await expect(
      admin.updateVariantStock(P.id, {}),
    ).rejects.toMatchObject({ status: 503 });

    await q(`DROP TRIGGER e2e_fail ON product_variant`);
    await stock.onModuleInit(); // the next boot
    expect(stock.isReady).toBe(true);
    expect(await grid(P.id)).toEqual([['Red', 'S', 4]]);
    await expectVariantsOk();
  });
});

describe('on-demand conversion (ensureShared)', () => {
  it('a product added straight into the database after start-up is converted once, also when 8 requests race', async () => {
    const P = await phase1Product('Red', [
      [men, 'S', 3],
      [women, 'S', 3],
      [men, 'M', 1],
    ]);
    await Promise.all(
      Array.from({ length: 8 }, () => stock.ensureShared(ds.manager, P.id)),
    );
    expect(await grid(P.id)).toEqual([
      ['Red', 'M', 1],
      ['Red', 'S', 3],
    ]);
    expect(
      await q(`SELECT count(*)::int n FROM product_variant WHERE "productId" = $1`, [P.id]),
    ).toEqual([{ n: 2 }]);
    await expectVariantsOk();
  });
});

/* ================================================================== */

describe('the old admin forms on shared stock', () => {
  let p: any;

  it('add product: the same number in every type is the shared stock', async () => {
    p = await newProduct('Red', [
      [men, [['S', 5], ['M', 0], ['L', 3]]],
      [women, [['S', 5]]],
    ]);
    expect(await grid(p.id)).toEqual([
      ['Red', 'L', 3],
      ['Red', 'M', 0],
      ['Red', 'S', 5],
    ]);
    expect(await stockRows(p.id)).toEqual([
      ['men', 'S', 5],
      ['men', 'M', 0],
      ['men', 'L', 3],
      ['women', 'S', 5],
    ]);
    expect(await ifStockOf(p.id)).toBe(true);
    await expectVariantsOk();
  });

  it('add product: different numbers per type for one size is refused, and nothing is saved', async () => {
    const count = async () =>
      Number((await q(`SELECT count(*) n FROM product`))[0].n);
    const before = await count();
    await expect(
      newProduct('Red', [
        [men, [['S', 5]]],
        [women, [['S', 3]]],
      ]),
    ).rejects.toThrow(/one number for size S \(you entered 3 and 5\)/);
    expect(await count()).toBe(before);
  });

  it('edit: the type that changed wins; removed sizes are retired; a price per size is kept', async () => {
    const sId = await variantId(p.id, 'Red', 'S');
    const mId = await variantId(p.id, 'Red', 'M');
    await q(`UPDATE product_variant SET "priceOverride" = 1200 WHERE id = $1`, [sId]);
    await admin.refreshProductSummary(ds.manager, [p.id]);

    await editProduct(p.id, [
      [men, [['S', 9], ['L', 3], ['XL', 1]]], // S changed (Men only), M removed, XL new
      [women, [['S', 5]]],
    ]);
    expect(await grid(p.id)).toEqual([
      ['Red', 'L', 3],
      ['Red', 'S', 9],
      ['Red', 'XL', 1],
    ]);
    expect(await stockRows(p.id)).toEqual([
      ['men', 'S', 9],
      ['men', 'L', 3],
      ['men', 'XL', 1],
      ['women', 'S', 9],
    ]);
    const all = await variantsOf(p.id, { retired: true });
    expect(all.find((v) => v.id === sId).priceOverride).toBe(1200); // same row
    expect(all.find((v) => v.id === mId)).toMatchObject({ retired: true, stock: 0 });
    await expectVariantsOk();
  });

  it('edit: two types changed to different numbers is refused, nothing changes', async () => {
    const before = await grid(p.id);
    await expect(
      editProduct(p.id, [
        [men, [['S', 7], ['L', 3], ['XL', 1]]],
        [women, [['S', 8]]],
      ]),
    ).rejects.toThrow(/size S \(you entered 7 and 8\)/);
    expect(await grid(p.id)).toEqual(before);
  });

  it('edit: a removed size that comes back revives the same variant; colour change follows', async () => {
    const mId = await variantId(p.id, 'Red', 'M');
    await editProduct(
      p.id,
      [
        [men, [['S', 9], ['M', 2], ['L', 3], ['XL', 1]]],
        [women, [['S', 9]]],
      ],
      { colorCode: color.Blue.code },
    );
    expect(await variantId(p.id, 'Blue', 'M')).toBe(mId);
    expect(await grid(p.id)).toEqual([
      ['Blue', 'L', 3],
      ['Blue', 'M', 2],
      ['Blue', 'S', 9],
      ['Blue', 'XL', 1],
    ]);
    await expectVariantsOk();
  });

  it('edit: no types at all is allowed (as before); the product just cannot be sold', async () => {
    const other = await newProduct('Red', [[men, [['S', 2]]]]);
    await editProduct(other.id, []);
    expect(await grid(other.id)).toEqual([]);
    expect(await stockRows(other.id)).toEqual([]);
    await expect(addToCart(other.id, { category: men, size: 'S' })).rejects.toThrow(
      /no longer available/,
    );
    await expectVariantsOk();
  });

  it('inventory page (old rows): a change to either type changes the shared size', async () => {
    const [row] = await q(
      `SELECT id FROM product_size_category WHERE "productId" = $1 AND "categoryId" = $2 AND "sizeId" = $3`,
      [p.id, women, size.S],
    );
    await admin.updateProductStock(p.id, { [row.id]: -4 });
    expect((await grid(p.id)).find((v) => v[1] === 'S')[2]).toBe(5);
    expect(await stockRows(p.id)).toEqual(
      expect.arrayContaining([
        ['men', 'S', 5],
        ['women', 'S', 5],
      ]),
    );

    // both rows of one size changed at once: ambiguous, refused
    const rows = await q(
      `SELECT id FROM product_size_category WHERE "productId" = $1 AND "sizeId" = $2 ORDER BY id`,
      [p.id, size.S],
    );
    await expect(
      admin.updateProductStock(p.id, { [rows[0].id]: 1, [rows[1].id]: 1 }),
    ).rejects.toThrow();
    expect((await grid(p.id)).find((v) => v[1] === 'S')[2]).toBe(5);
    await expectVariantsOk();
  });

  it('inventory per variant: relative, never below 0, the label follows', async () => {
    const other = await newProduct('Red', [[men, [['S', 2], ['M', 1]]]]);
    const s = await variantId(other.id, 'Red', 'S');
    const m = await variantId(other.id, 'Red', 'M');
    await admin.updateVariantStock(other.id, { [s]: -5, [m]: -1 });
    expect(await grid(other.id)).toEqual([
      ['Red', 'M', 0],
      ['Red', 'S', 0],
    ]);
    expect(await ifStockOf(other.id)).toBe(false);
    await admin.updateVariantStock(other.id, { [m]: 3 });
    expect(await ifStockOf(other.id)).toBe(true);
    // a variant of another product is refused
    await expect(admin.updateVariantStock(p.id, { [s]: 1 })).rejects.toThrow(
      /not found/,
    );
    await expectVariantsOk();
  });
});

/* ================================================================== */

describe('colours', () => {
  let p: any;

  beforeAll(async () => {
    p = await newProduct('Red', [
      [men, [['S', 3], ['M', 2]]],
      [women, [['S', 3]]],
    ]);
    await addColour(p.id, 'Blue', [
      ['S', 4],
      ['M', 1],
    ]);
  });

  it('old rows show the total over all colours', async () => {
    expect(await stockRows(p.id)).toEqual([
      ['men', 'S', 7],
      ['men', 'M', 3],
      ['women', 'S', 7],
    ]);
    await expectVariantsOk();
  });

  it('old add-to-cart (size only) asks for a colour when the size exists in several', async () => {
    await expect(addToCart(p.id, { category: men, size: 'S' })).rejects.toThrow(
      /choose a colour/,
    );
  });

  it('by variantId: the right colour; name and colour saved on the line', async () => {
    // colorId without a variant id is the product's main colour (what a
    // product card's quick add sends), not a choice: refused
    await expect(
      addToCart(p.id, { category: men, size: 'S', colorId: color.Blue.id }),
    ).rejects.toThrow(/choose a colour/);

    const blueS = await variantId(p.id, 'Blue', 'S');
    const byColour = await addToCart(p.id, { category: men, variantId: blueS });
    expect(await variantOfLine(byColour.id)).toBe(blueS);
    expect(byColour.colorName).toBe('Blue');
    expect(byColour.ProductName).toMatch(/^Blue E2E Tee/);

    const redM = await variantId(p.id, 'Red', 'M');
    const byId = await addToCart(p.id, { category: men, variantId: redM });
    expect(await variantOfLine(byId.id)).toBe(redM);
    expect(byId.size).toBe('M');

    // a variant of another product, or one the type doesn't list
    const other = await newProduct('Red', [[men, [['S', 1]]]]);
    const foreign = await variantId(other.id, 'Red', 'S');
    await expect(
      addToCart(p.id, { category: men, variantId: foreign }),
    ).rejects.toThrow(/no longer available/);
    await expect(
      addToCart(p.id, { category: women, variantId: redM }),
    ).rejects.toThrow(/no longer available/);
  });

  it('an order takes only its colour; cancel gives it back to that colour', async () => {
    const blueS = await variantId(p.id, 'Blue', 'S');
    const c = await addToCart(p.id, { category: women, variantId: blueS, Quantity: 3 });
    const order = await placeOrder([c.id]);
    // the customer's order page (an allowlist of fields) shows the colour
    const lines: any[] = await admin.getBuyingHistoryByToken(
      order.trackingToken,
      undefined,
      '01712345678',
    );
    expect(lines.map((l) => [l.size, l.colorName])).toEqual([['S', 'Blue']]);
    expect(await grid(p.id)).toEqual([
      ['Red', 'M', 2],
      ['Red', 'S', 3],
      ['Blue', 'M', 1],
      ['Blue', 'S', 1],
    ]);
    expect(await stockRows(p.id)).toEqual([
      ['men', 'S', 4],
      ['men', 'M', 3],
      ['women', 'S', 4],
    ]);
    // more than the colour has is refused even though the size total has it
    await expect(
      addToCart(p.id, { category: men, variantId: blueS, Quantity: 2 }),
    ).rejects.toThrow(/only 1 left/i);

    await cancel(order.trackingToken);
    expect((await grid(p.id)).find((v) => v[0] === 'Blue' && v[1] === 'S')[2]).toBe(4);
    await expectVariantsOk();
  });

  it('the old forms refuse a product with several colours (409) instead of flattening it', async () => {
    const before = await grid(p.id);
    await expect(
      editProduct(p.id, [[men, [['S', 1]]]]),
    ).rejects.toMatchObject({ status: 409 });
    const [row] = await q(
      `SELECT id FROM product_size_category WHERE "productId" = $1 LIMIT 1`,
      [p.id],
    );
    await expect(
      admin.updateProductStock(p.id, { [row.id]: 1 }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await grid(p.id)).toEqual(before);
  });

  it('per colour stock change through the variant endpoint', async () => {
    const blueM = await variantId(p.id, 'Blue', 'M');
    await admin.updateVariantStock(p.id, { [blueM]: 5 });
    expect((await grid(p.id)).find((v) => v[0] === 'Blue' && v[1] === 'M')[2]).toBe(6);
    expect(await stockRows(p.id)).toEqual(
      expect.arrayContaining([['men', 'M', 8]]),
    );
    await expectVariantsOk();
  });

  it('a retired variant cannot be bought or restocked; a cancel of it puts nothing back', async () => {
    const blueM = await variantId(p.id, 'Blue', 'M');
    const c = await addToCart(p.id, { category: men, variantId: blueM, Quantity: 2 });
    const order = await placeOrder([c.id]);
    await q(`UPDATE product_variant SET retired = true, stock = 0 WHERE id = $1`, [blueM]);
    await stock.deriveStockRows(ds.manager, [p.id]);
    await admin.refreshProductSummary(ds.manager, [p.id]);

    await expect(
      addToCart(p.id, { category: men, variantId: blueM }),
    ).rejects.toThrow(/no longer available/);
    await expect(
      admin.updateVariantStock(p.id, { [blueM]: 1 }),
    ).rejects.toMatchObject({ status: 409 });
    await cancel(order.trackingToken);
    const [v] = await q(`SELECT stock, retired FROM product_variant WHERE id = $1`, [blueM]);
    expect(v).toEqual({ stock: 0, retired: true });
    await expectVariantsOk();
  });
});

describe('price per size', () => {
  it('checkout charges the size price; discount and VAT still come from the product', async () => {
    const p = await newProduct(
      'Red',
      [[men, [['S', 5], ['XL', 5]]]],
      { discountPercentage: 10, vatPercentage: 5 },
    );
    const xl = await variantId(p.id, 'Red', 'XL');
    await q(`UPDATE product_variant SET "priceOverride" = 1200 WHERE id = $1`, [xl]);
    await admin.refreshProductSummary(ds.manager, [p.id]);

    const big = await addToCart(p.id, { category: men, variantId: xl, Quantity: 2 });
    const small = await addToCart(p.id, { category: men, size: 'S', Quantity: 1 });
    await placeOrder([big.id]);
    await placeOrder([small.id]);
    const [b] = await q(`SELECT "unitPrice", "totalPrice" FROM cart WHERE id = $1`, [big.id]);
    const [s] = await q(`SELECT "unitPrice", "totalPrice" FROM cart WHERE id = $1`, [small.id]);
    // 1200 - 10% + 5% = 1140; 1000 - 10% + 5% = 950
    expect(Number(b.unitPrice)).toBe(1140);
    expect(Number(b.totalPrice)).toBe(2280);
    expect(Number(s.unitPrice)).toBe(950);
    expect(Number(s.totalPrice)).toBe(950);
  });
});

describe('deletes the old schema allowed still work', () => {
  it('deleting a product removes its colours and variants', async () => {
    const other = await newProduct('Red', [[men, [['S', 1]]]]);
    await admin.deleteProductById(other.id);
    expect(await q(`SELECT id FROM product WHERE id = $1`, [other.id])).toEqual([]);
    expect(await variantsOf(other.id, { retired: true })).toEqual([]);
    expect(
      await q(`SELECT id FROM product_color WHERE "productId" = $1`, [other.id]),
    ).toEqual([]);
    await expectVariantsOk();
  });

  it('deleting a size no product lists still works (also one only a retired variant had)', async () => {
    const [{ id }] = await q(`INSERT INTO size (name) VALUES ('XXL') RETURNING id`);
    size.XXL = id;
    const other = await newProduct('Red', [[men, [['S', 1], ['XXL', 1]]]]);
    await editProduct(other.id, [[men, [['S', 1]]]]); // XXL retired
    // admin "Manage attributes" (DELETE /admin/deleteSize/:id goes here too)
    await attributes.remove('sizes', id);
    expect(await q(`SELECT id FROM size WHERE id = $1`, [id])).toEqual([]);
    expect(await grid(other.id)).toEqual([['Red', 'S', 1]]);
    await expectVariantsOk();
  });
});

/* ================================================================== */
/* The new product form (phase 4) and what the storefront reads (3)    */
/* ================================================================== */

describe('the new product form: every colour and size in one form', () => {
  let p: any;
  let k = 0;
  const createForm = async (variants: any, extra = {}) => {
    k += 1;
    return admin.createProductWithVariants(
      {
        name: `Form Tee ${k}`,
        serialNo: `F-${k}`,
        description: 'form',
        sellingPrice: '1000',
        discountPercentage: '0',
        vatPercentage: '0',
        publishable: 'true',
        variants: JSON.stringify(variants),
        ...extra,
      },
      await makeImage(),
    ) as Promise<any>;
  };
  const updateForm = (id: number, variants: any, extra = {}) =>
    admin.updateProductWithVariants(id, {
      ifStock: 'true',
      variants: JSON.stringify(variants),
      ...extra,
    }) as Promise<any>;
  const colourRows = (productId: number) =>
    q(
      `SELECT pc.id, c.name, pc."sortOrder", pc.retired FROM product_color pc
         LEFT JOIN colors c ON c.id = pc."colorId"
        WHERE pc."productId" = $1 ORDER BY pc.id`,
      [productId],
    );

  it('creates a product with two colours, sizes per colour and a price per size', async () => {
    p = await createForm({
      types: [
        { categoryId: men, sizeIds: [size.S, size.M, size.L] },
        { categoryId: women, sizeIds: [size.S] },
      ],
      colours: [
        { colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 5 }, { sizeId: size.M, stock: 2 }] },
        { colorId: color.Blue.id, sizes: [{ sizeId: size.S, stock: 0 }, { sizeId: size.L, stock: 3 }] },
      ],
      sizePrices: [{ sizeId: size.L, price: 1300 }],
    });
    expect(await grid(p.id)).toEqual([
      ['Red', 'M', 2],
      ['Red', 'S', 5],
      ['Blue', 'L', 3],
      ['Blue', 'S', 0],
    ]);
    expect(await stockRows(p.id)).toEqual([
      ['men', 'S', 5],
      ['men', 'M', 2],
      ['men', 'L', 3],
      ['women', 'S', 5],
    ]);
    expect((await variantsOf(p.id)).map((v) => [v.size, v.priceOverride])).toEqual([
      ['M', null],
      ['S', null],
      ['L', 1300],
      ['S', null],
    ]);
    const [row] = await q(
      `SELECT "colorId", "ifStock", "productId", publishable, "colourCount", "colourIds", "priceFrom", "priceTo" FROM product WHERE id = $1`,
      [p.id],
    );
    expect(row).toMatchObject({
      colorId: color.Red.id,
      ifStock: true,
      publishable: true,
      // for product cards: 2 colours, "from ৳1000" (S, M) to ৳1300 (L)
      colourCount: 2,
      priceFrom: 1000,
      priceTo: 1300,
    });
    // for the shop's colour filter: every colour, not just the first
    expect(row.colourIds).toEqual(
      [color.Red.id, color.Blue.id].sort((a, b) => a - b),
    );
    expect(row.productId).toMatch(/^form-tee-\d+-\d+$/);

    // the result carries what the form needs next (colour ids for photos)
    expect(p.colours.map((c) => [c.name, c.sizes.length])).toEqual([
      ['Red', 2],
      ['Blue', 2],
    ]);
    await expectVariantsOk();
  });

  it('the photo badge (Kids / Toddler / none) is saved from the form', async () => {
    const one = {
      types: [{ categoryId: men, sizeIds: [size.S] }],
      colours: [{ colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 1 }] }],
      sizePrices: [],
    };
    const badgeOf = async (id: number) => (await q(`SELECT "ageBadge" FROM product WHERE id = $1`, [id]))[0].ageBadge;
    const made = await createForm(one, { ageBadge: 'kids' });
    expect(await badgeOf(made.id)).toBe('kids');
    expect((await admin.getProductDetails(await slugOf(made.id)) as any).ageBadge).toBe('kids');
    await updateForm(made.id, one, { ageBadge: 'toddler' });
    expect(await badgeOf(made.id)).toBe('toddler');
    await updateForm(made.id, one); // not sent: unchanged
    expect(await badgeOf(made.id)).toBe('toddler');
    await updateForm(made.id, one, { ageBadge: '' });
    expect(await badgeOf(made.id)).toBeNull();
    await expect(updateForm(made.id, one, { ageBadge: 'adults' })).rejects.toThrow(/Kids, Toddler or none/);
    await expect(createForm(one, { ageBadge: 'KIDS' })).rejects.toThrow(/Kids, Toddler or none/);
    expect(await badgeOf((await createForm(one)).id)).toBeNull(); // default: none
  });

  it('the display priority is saved from the form', async () => {
    const one = {
      types: [{ categoryId: men, sizeIds: [size.S] }],
      colours: [{ colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 1 }] }],
      sizePrices: [],
    };
    const priorityOf = async (id: number) =>
      (await q(`SELECT "displayPriority" AS n FROM product WHERE id = $1`, [id]))[0].n;
    const made = await createForm(one, { displayPriority: '100' });
    expect(await priorityOf(made.id)).toBe(100);
    // the lists the storefront sorts carry it
    const listed: any[] = await admin.getPublishableProductsBySubSubCatId(men);
    expect(listed.find((x) => x.id === made.id)?.displayPriority).toBe(100);
    await updateForm(made.id, one, { displayPriority: '2' });
    expect(await priorityOf(made.id)).toBe(2);
    await updateForm(made.id, one); // not sent: unchanged
    expect(await priorityOf(made.id)).toBe(2);
    await updateForm(made.id, one, { displayPriority: '' });
    expect(await priorityOf(made.id)).toBe(0);
    for (const bad of ['-1', '1.5', 'abc', '1000000']) {
      await expect(updateForm(made.id, one, { displayPriority: bad })).rejects.toThrow(/Display priority/);
    }
    expect(await priorityOf((await createForm(one)).id)).toBe(0); // default
  });

  it('get-product-by-id: colours with sizes, stock and prices; "from" and "to" prices', async () => {
    const d: any = await admin.getProductDetails(await slugOf(p.id));
    expect(d.priceFrom).toBe(1000);
    expect(d.priceTo).toBe(1300);
    expect(d.colours.map((c) => ({
      name: c.name,
      code: c.colorCode,
      sizes: c.sizes.map((s) => [s.size, s.stock, s.price]),
    }))).toEqual([
      { name: 'Red', code: '#f00', sizes: [['S', 5, null], ['M', 2, null]] },
      { name: 'Blue', code: '#00f', sizes: [['S', 0, null], ['L', 3, 1300]] },
    ]);
    expect(d.sizePrices).toEqual([
      { sizeId: size.S, size: 'S', price: null },
      { sizeId: size.M, size: 'M', price: null },
      { sizeId: size.L, size: 'L', price: 1300 },
    ]);
    // the old fields are still there for the old storefront
    expect(d.pscs).toHaveLength(4);
    expect(d.color.name).toBe('Red');
  });

  it('a size the shop sells but no colour has (or the reverse) is refused, naming the size; nothing saved', async () => {
    const count = async () => Number((await q(`SELECT count(*) n FROM product`))[0].n);
    const before = await count();
    await expect(
      createForm({
        types: [{ categoryId: men, sizeIds: [size.S, size.XL] }],
        colours: [{ colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 1 }] }],
        sizePrices: [],
      }),
    ).rejects.toThrow(/offers size XL, but no colour has it/);
    await expect(
      createForm({
        types: [{ categoryId: men, sizeIds: [size.S] }],
        colours: [{ colorId: 999999, sizes: [{ sizeId: size.S, stock: 1 }] }],
        sizePrices: [],
      }),
    ).rejects.toThrow(/colours no longer exists/);
    await expect(
      createForm({ types: [], colours: [] }, {}),
    ).rejects.toThrow(/at least one colour/);
    await expect(
      createForm(
        {
          types: [{ categoryId: men, sizeIds: [size.S] }],
          colours: [{ colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 1 }] }],
          sizePrices: [],
        },
        { name: '  ' },
      ),
    ).rejects.toThrow(/Name is required/);
    expect(await count()).toBe(before);
  });

  it('edit keeps an order placed while the form was open (stock applied relative to what the form showed)', async () => {
    const redS = await variantId(p.id, 'Red', 'S');
    const c = await addToCart(p.id, { category: women, variantId: redS, Quantity: 2 });
    await placeOrder([c.id]); // Red S 5 -> 3, while the admin's form still shows 5
    const colours = await colourRows(p.id);
    const red = colours.find((x) => x.name === 'Red').id;
    const blue = colours.find((x) => x.name === 'Blue').id;
    await updateForm(p.id, {
      types: [
        { categoryId: men, sizeIds: [size.S, size.M, size.L] },
        { categoryId: women, sizeIds: [size.S] },
      ],
      colours: [
        { id: red, colorId: color.Red.id, sizes: [
          { sizeId: size.S, stock: 6, stockBefore: 5 }, // admin added 1
          { sizeId: size.M, stock: 2, stockBefore: 2 },
        ] },
        { id: blue, colorId: color.Blue.id, sizes: [
          { sizeId: size.S, stock: 0, stockBefore: 0 },
          { sizeId: size.L, stock: 3, stockBefore: 3 },
        ] },
      ],
      sizePrices: [{ sizeId: size.L, price: 1350 }],
    });
    expect((await grid(p.id)).find((v) => v[0] === 'Red' && v[1] === 'S')[2]).toBe(4);
    expect((await variantsOf(p.id)).find((v) => v.size === 'L').priceOverride).toBe(1350);
    await expectVariantsOk();
  });

  it('edit: remove a colour (retired, its order lines keep it), reorder, add a size; the first colour is the product colour', async () => {
    const colours = await colourRows(p.id);
    const blue = colours.find((x) => x.name === 'Blue').id;
    const redVariants = (await variantsOf(p.id)).filter((v) => v.colour === 'Red');
    await updateForm(p.id, {
      types: [{ categoryId: men, sizeIds: [size.S, size.L] }],
      colours: [
        { id: blue, colorId: color.Blue.id, sizes: [
          { sizeId: size.S, stock: 2, stockBefore: 0 },
          { sizeId: size.L, stock: 3, stockBefore: 3 },
        ] },
      ],
      sizePrices: [],
    });
    expect(await grid(p.id)).toEqual([
      ['Blue', 'L', 3],
      ['Blue', 'S', 2],
    ]);
    expect((await colourRows(p.id)).map((c) => [c.name, c.retired])).toEqual([
      ['Red', true],
      ['Blue', false],
    ]);
    const all = await variantsOf(p.id, { retired: true });
    for (const v of redVariants) {
      expect(all.find((x) => x.id === v.id)).toMatchObject({ retired: true, stock: 0 });
    }
    expect((await variantsOf(p.id)).every((v) => v.priceOverride === null)).toBe(true);
    const [row] = await q(
      `SELECT "colorId", "colourCount", "colourIds" FROM product WHERE id = $1`,
      [p.id],
    );
    expect(row.colorId).toBe(color.Blue.id);
    // the retired colour leaves the card summary and the colour filter
    expect(row.colourCount).toBe(1);
    expect(row.colourIds).toEqual([color.Blue.id]);
    expect(await stockRows(p.id)).toEqual([
      ['men', 'S', 2],
      ['men', 'L', 3],
    ]);
    await expectVariantsOk();
  });

  it('edit: a colour that comes back (by colour, no id) revives its row and variants', async () => {
    const redRow = (await colourRows(p.id)).find((x) => x.name === 'Red').id;
    const redS = await variantId(p.id, 'Red', 'S');
    await updateForm(p.id, {
      types: [{ categoryId: men, sizeIds: [size.S, size.L] }],
      colours: [
        { colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 1 }] },
        { id: (await colourRows(p.id)).find((x) => x.name === 'Blue').id, colorId: color.Blue.id, sizes: [
          { sizeId: size.S, stock: 2, stockBefore: 2 },
          { sizeId: size.L, stock: 3, stockBefore: 3 },
        ] },
      ],
      sizePrices: [],
    });
    expect((await colourRows(p.id)).map((c) => [c.id, c.name, c.retired, c.sortOrder])).toEqual([
      [redRow, 'Red', false, 0],
      [expect.any(Number), 'Blue', false, 1],
    ]);
    expect(await variantId(p.id, 'Red', 'S')).toBe(redS);
    expect(await grid(p.id)).toEqual([
      ['Red', 'S', 1],
      ['Blue', 'L', 3],
      ['Blue', 'S', 2],
    ]);
    await expectVariantsOk();
  });

  it("edit: a colour id of another product is refused (stale page), nothing changes", async () => {
    const other = await newProduct('Red', [[men, [['S', 1]]]]);
    const [otherRow] = await colourRows(other.id);
    const before = await grid(p.id);
    await expect(
      updateForm(p.id, {
        types: [{ categoryId: men, sizeIds: [size.S] }],
        colours: [{ id: otherRow.id, colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 9 }] }],
        sizePrices: [],
      }),
    ).rejects.toThrow(/Reload the page/);
    expect(await grid(p.id)).toEqual(before);
  });

  it('edit: everything at 0 turns "In stock" off; stock back turns it on', async () => {
    const q2 = await createForm({
      types: [{ categoryId: men, sizeIds: [size.S] }],
      colours: [{ colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 1 }] }],
      sizePrices: [],
    });
    const [row] = await colourRows(q2.id);
    await updateForm(q2.id, {
      types: [{ categoryId: men, sizeIds: [size.S] }],
      colours: [{ id: row.id, colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 0, stockBefore: 1 }] }],
      sizePrices: [],
    });
    expect(await ifStockOf(q2.id)).toBe(false);
    await updateForm(q2.id, {
      types: [{ categoryId: men, sizeIds: [size.S] }],
      colours: [{ id: row.id, colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 4, stockBefore: 0 }] }],
      sizePrices: [],
    });
    expect(await ifStockOf(q2.id)).toBe(true);
  });

  it('works on a product made with the old form (one colour, ids from get-product-by-id)', async () => {
    const old = await newProduct('Red', [
      [men, [['S', 3], ['M', 1]]],
      [women, [['S', 3]]],
    ]);
    const d: any = await admin.getProductDetails(await slugOf(old.id));
    const red = d.colours[0];
    await updateForm(old.id, {
      types: [
        { categoryId: men, sizeIds: [size.S, size.M] },
        { categoryId: women, sizeIds: [size.S] },
      ],
      colours: [
        { id: red.id, colorId: color.Red.id, sizes: red.sizes.map((s) => ({ sizeId: s.sizeId, stock: s.stock, stockBefore: s.stock })) },
        { colorId: color.Blue.id, sizes: [{ sizeId: size.S, stock: 2 }] },
      ],
      sizePrices: [{ sizeId: size.M, price: 1100 }],
    });
    expect(await grid(old.id)).toEqual([
      ['Red', 'M', 1],
      ['Red', 'S', 3],
      ['Blue', 'S', 2],
    ]);
    expect(await stockRows(old.id)).toEqual([
      ['men', 'S', 5],
      ['men', 'M', 1],
      ['women', 'S', 5],
    ]);
    await expectVariantsOk();
  });

  it('photos per colour: added to a colour, listed under it, not in the product gallery; deleted with their files', async () => {
    const d0: any = await admin.getProductDetails(await slugOf(p.id));
    const blue = d0.colours.find((c) => c.name === 'Blue');
    const general = await admin.addProductPicturesFor(p.id, null, [await makeImage()]);
    const pics = await admin.addProductPicturesFor(p.id, blue.id, [
      await makeImage(),
      await makeImage(),
    ]);
    expect(pics.map((x) => x.sortOrder)).toEqual([0, 1]);

    const d: any = await admin.getProductDetails(await slugOf(p.id));
    expect(d.colours.find((c) => c.name === 'Blue').pictures.map((x) => x.id)).toEqual(
      pics.map((x) => x.id),
    );
    expect(d.colours.find((c) => c.name === 'Red').pictures).toEqual([]);
    expect(d.productPictures.map((x) => x.id)).toEqual([general[0].id]);

    // a colour of another product is refused
    const other = await newProduct('Red', [[men, [['S', 1]]]]);
    const [otherRow] = await colourRows(other.id);
    await expect(
      admin.addProductPicturesFor(p.id, otherRow.id, [await makeImage()]),
    ).rejects.toThrow(/not part of this product/);

    const file = join(UPLOADS, pics[0].filename);
    expect(fs.existsSync(file)).toBe(true);
    await admin.deleteProductPicture(p.id, pics[0].id);
    expect(fs.existsSync(file)).toBe(false);
    await expect(admin.deleteProductPicture(other.id, pics[1].id)).rejects.toThrow(
      /not found/,
    );
  });

  it('checkout charges the size price of the colour bought', async () => {
    const x = await createForm(
      {
        types: [{ categoryId: men, sizeIds: [size.S, size.XL] }],
        colours: [
          { colorId: color.Red.id, sizes: [{ sizeId: size.S, stock: 2 }, { sizeId: size.XL, stock: 2 }] },
          { colorId: color.Blue.id, sizes: [{ sizeId: size.XL, stock: 2 }] },
        ],
        sizePrices: [{ sizeId: size.XL, price: 1250 }],
      },
      { discountPercentage: '20', vatPercentage: '0' },
    );
    const blueXL = await variantId(x.id, 'Blue', 'XL');
    const c = await addToCart(x.id, { category: men, variantId: blueXL, Quantity: 1 });
    await placeOrder([c.id]);
    const [line] = await q(`SELECT "unitPrice", "colorName", size FROM cart WHERE id = $1`, [c.id]);
    expect(Number(line.unitPrice)).toBe(1000); // 1250 - 20%
    expect(line).toMatchObject({ colorName: 'Blue', size: 'XL' });
    expect((await grid(x.id)).find((v) => v[0] === 'Blue')[2]).toBe(1);
  });
});

describe('cart listing', () => {
  it("carries each line's variant, so the cart shows the size price checkout charges", async () => {
    const p = await newProduct('Red', [[men, [['S', 3], ['XL', 3]]]]);
    const xl = await variantId(p.id, 'Red', 'XL');
    await q(`UPDATE product_variant SET "priceOverride" = 1400 WHERE id = $1`, [xl]);
    await admin.refreshProductSummary(ds.manager, [p.id]);
    const who = newShopper();
    await admin.createNewCart({ productId: await slugOf(p.id), category: men, variantId: xl, Quantity: 1, customerEmail: who });
    const [line]: any = await admin.getAllCarts(who);
    expect(line.variant).toMatchObject({ id: xl, priceOverride: 1400 });
    expect(line.product.sellingPrice).toBe(1000);
  });
});
