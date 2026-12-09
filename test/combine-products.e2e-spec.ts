/* "Combine products" (docs/COMBINE_PRODUCTS.md), end to end.
 *
 * Boots the real app against a THROWAWAY Postgres database, makes products
 * the way production has them (one per colour / per Men-Women line, made
 * with the old admin form), and checks:
 *   - a new colour moves over with its stock, photos and listings;
 *   - the same colour keeps the HIGHEST number per size (never the sum) and
 *     reports what to recount; every type lists every size;
 *   - photos the admin unticks are left out;
 *   - order lines, open carts, wishes, views and home-page rows follow;
 *     an open cart can still be checked out, an old order of a combined
 *     product restocks the main product on cancel;
 *   - the combined product is hidden, redirects, and can't be edited,
 *     restocked or published again;
 *   - prices that change need the admin's consent; a change since the
 *     preview, a blocker, or a failing safety check changes NOTHING;
 *   - combining while an order is placed stays consistent;
 *   - after every step: checkVariants (the production check) stays ok and
 *     the next boot's migration has nothing to do.
 *
 * Database: <DB_NAME from .env>_combine_e2e (or COMBINE_E2E_DB_NAME),
 * created if missing and WIPED at the start of every run. Refuses names not
 * ending in _e2e / _test and non-local hosts.
 *
 *   npm run test:combine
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

import { checkVariants } from 'src/Variants/variant-check';
import type { AdminService as AdminServiceType } from 'src/Admin/Services/admin.service';
import type { VariantStockService as StockType } from 'src/Variants/variant-stock.service';
import type { CombineProductsService as CombineType } from 'src/Admin/combine-products/combine-products.service';

jest.setTimeout(5 * 60 * 1000);

const envFile = dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.COMBINE_E2E_DB_NAME || `${BASE_DB}_combine_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB)) {
  throw new Error(`Refusing to run: test database "${TEST_DB}" must end in _e2e or _test`);
}
if (TEST_DB === BASE_DB) throw new Error('Refusing to run: test database equals the app database');
if (!['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST))) {
  throw new Error(`Refusing to run against non-local DB host "${DB_HOST}"`);
}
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
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [TEST_DB]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE "${TEST_DB.replace(/"/g, '')}"`);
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
let stock: StockType;
let combine: CombineType;
const q = (sql: string, params?: any[]) => ds.query(sql, params);

let men: number;
let women: number;
let couplesType: number;
const size: Record<string, number> = {};
const color: Record<string, number> = {};

const UPLOADS = join(process.cwd(), 'uploads');
const createdFiles: string[] = [];
const uploadsExisted = fs.existsSync(UPLOADS);

async function makeImage(): Promise<string> {
  if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });
  const name = `e2e-combine-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
  await sharp({ create: { width: 4, height: 4, channels: 3, background: '#888' } })
    .png()
    .toFile(join(UPLOADS, name));
  createdFiles.push(join(UPLOADS, name));
  createdFiles.push(join(UPLOADS, 'thumb', name.replace(/\.png$/, '.webp')));
  createdFiles.push(join(UPLOADS, 'side-thumb', name.replace(/\.png$/, '.webp')));
  return name;
}

// catsInfo as the old admin form sends it: [catId, [sizeId, qty], ..., catId]
type Spec = [number, [string, number][]][];
const catsInfo = (spec: Spec) =>
  JSON.stringify(spec.flatMap(([cat, sizes]) => [cat, ...sizes.map(([s, qty]) => [size[s], qty])]));

let k = 0;
/** A product the way production has them: old form, one colour. */
async function oldProduct(name: string, colour: string, spec: Spec, extra: Record<string, any> = {}) {
  k += 1;
  const p: any = await admin.createNewProduct({
    name,
    serialNo: `C-${k}`,
    description: 'e2e',
    color: colour,
    catsInfo: catsInfo(spec),
    filename: await makeImage(),
    sellingPrice: 1000,
    discountPercentage: 0,
    vatPercentage: 0,
    publishable: true,
    ...extra,
  });
  return Number(p.id);
}

async function addPicture(productId: number) {
  const file = await makeImage();
  const [r] = await q(
    `INSERT INTO "product-pictures" (filename, "productId", "sortOrder") VALUES ($1, $2, 0) RETURNING id`,
    [file, productId],
  );
  return { id: Number(r.id), file };
}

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

/** Next boot's migration must find nothing to do. */
async function expectBootNoOp() {
  const r = await stock.migrate();
  expect({
    productsMigrated: r.productsMigrated,
    colorsCreated: r.colorsCreated,
    linesLinked: r.linesLinked,
    stockRowsUpdated: r.stockRowsUpdated,
    summariesUpdated: r.summariesUpdated,
  }).toEqual({ productsMigrated: 0, colorsCreated: 0, linesLinked: 0, stockRowsUpdated: 0, summariesUpdated: 0 });
}

// [colour, size, stock] of live variants, colour order then size name
const grid = async (productId: number) =>
  (
    await q(
      `SELECT c.name AS colour, s.name AS size, v.stock
         FROM product_variant v
         JOIN product_color pc ON pc.id = v."productColorId"
         LEFT JOIN colors c ON c.id = pc."colorId"
         LEFT JOIN size s ON s.id = v."sizeId"
        WHERE v."productId" = $1 AND NOT v.retired
        ORDER BY pc."sortOrder", pc.id, s.name`,
      [productId],
    )
  ).map((r) => [r.colour, r.size, Number(r.stock)]);

const variantId = async (productId: number, colour: string, s: string) =>
  Number(
    (
      await q(
        `SELECT v.id FROM product_variant v
           JOIN product_color pc ON pc.id = v."productColorId"
           JOIN colors c ON c.id = pc."colorId" JOIN size s ON s.id = v."sizeId"
          WHERE v."productId" = $1 AND c.name = $2 AND s.name = $3 AND NOT v.retired`,
        [productId, colour, s],
      )
    )[0]?.id,
  );

const slugOf = async (productId: number) =>
  (await q(`SELECT "productId" FROM product WHERE id = $1`, [productId]))[0].productId;
const row = async (productId: number) =>
  (await q(`SELECT * FROM product WHERE id = $1`, [productId]))[0];

let shopper = 0;
const newShopper = () => `e2e-combine-${++shopper}@test.local`;

async function addToCart(productId: number, body: Record<string, any>, email = newShopper()) {
  return (await admin.createNewCart({
    productId: await slugOf(productId),
    Quantity: 1,
    customerEmail: email,
    ...body,
  })) as any;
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

/** Preview, then combine with its fingerprint. */
async function doCombine(mainId: number, otherIds: number[], { acceptPriceChanges = false } = {}) {
  const preview = await combine.preview({ mainId, otherIds });
  const res = await combine.combine({
    mainId,
    otherIds,
    fingerprint: preview.fingerprint,
    acceptPriceChanges,
  });
  return { preview, res: res.data, audit: res.audit };
}

/** Everything a combine could touch, to prove a refused one changed nothing. */
const snapshot = async () => ({
  products: await q(`SELECT id, publishable, "ifStock", "mergedIntoId", "colorId", "colourCount", "colourIds", "salesCount" FROM product ORDER BY id`),
  colours: await q(`SELECT id, "productId", "colorId", retired, "sortOrder" FROM product_color ORDER BY id`),
  variants: await q(`SELECT id, "productId", "productColorId", "sizeId", stock, retired, "priceOverride" FROM product_variant ORDER BY id`),
  listings: await q(`SELECT id, "productId", "categoryId", "sizeId", quantity FROM product_size_category ORDER BY id`),
  carts: await q(`SELECT id, "productId", "variantId" FROM cart ORDER BY id`),
  pictures: await q(`SELECT id, "productId", "productColorId", "sortOrder" FROM "product-pictures" ORDER BY id`),
  wishes: await q(`SELECT id, "productId", "customerId" FROM "wish-list" ORDER BY id`),
  sections: await q(`SELECT id, "productIds" FROM "home-section" ORDER BY id`),
});

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const { AdminService } = await import('src/Admin/Services/admin.service');
  const { VariantStockService } = await import('src/Variants/variant-stock.service');
  const { CombineProductsService } = await import('src/Admin/combine-products/combine-products.service');

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ logger: ['error'] });
  app.setGlobalPrefix('api');
  await app.init();

  ds = app.get(DataSource);
  const [{ current_database }] = await q('SELECT current_database()');
  if (current_database !== TEST_DB) throw new Error(`Connected to "${current_database}", expected "${TEST_DB}"`);

  admin = app.get(AdminService, { strict: false });
  stock = app.get(VariantStockService, { strict: false });
  combine = app.get(CombineProductsService, { strict: false });
  expect(stock.isReady).toBe(true);

  const [cat] = await q(`INSERT INTO category (name, "isGenderVaried") VALUES ('T-Shirt', true) RETURNING id`);
  const [sub] = await q(`INSERT INTO "sub-category" (name, "categoryId") VALUES ('Regular', $1) RETURNING id`, [cat.id]);
  [{ id: men }] = await q(`INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Men', $1) RETURNING id`, [sub.id]);
  [{ id: women }] = await q(`INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Women', $1) RETURNING id`, [sub.id]);
  const [ccat] = await q(`INSERT INTO category (name) VALUES ('Couples') RETURNING id`);
  const [csub] = await q(`INSERT INTO "sub-category" (name, "categoryId") VALUES ('Couple Tee', $1) RETURNING id`, [ccat.id]);
  [{ id: couplesType }] = await q(`INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Couple', $1) RETURNING id`, [csub.id]);
  for (const s of ['S', 'M', 'L', 'XL']) {
    [{ id: size[s] }] = await q(`INSERT INTO size (name) VALUES ($1) RETURNING id`, [s]);
  }
  for (const [name, code] of [['Black', '#000'], ['White', '#fff'], ['Red', '#f00']]) {
    [{ id: color[name] }] = await q(`INSERT INTO colors (name, "colorCode") VALUES ($1, $2) RETURNING id`, [name, code]);
  }
  await q(`INSERT INTO "delivery-status" (id, name) VALUES (1, 'Pending'), (7, 'Cancelled')`);
  await q(`INSERT INTO "payment-method" (id, name) VALUES (1, 'Cash on delivery'), (8, 'Pay at pickup')`);
});

afterAll(async () => {
  await app?.close();
  for (const f of createdFiles) fs.rmSync(f, { force: true });
  for (const dir of ['thumb', 'side-thumb']) {
    const d = join(UPLOADS, dir);
    if (fs.existsSync(d) && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
  }
  if (!uploadsExisted && fs.existsSync(UPLOADS) && fs.readdirSync(UPLOADS).length === 0) fs.rmdirSync(UPLOADS);
});

/* ================================================================== */

describe('a new colour: "Black Raven Tee" + "White Raven Tee"', () => {
  let A: number;
  let B: number;
  let openLine: any;
  let order: any;
  let bPic: { id: number; file: string };
  let bFeatured: string;
  let section: number;
  let res: any;
  let preview: any;

  beforeAll(async () => {
    A = await oldProduct('Black Raven Tee', 'Black', [[men, [['S', 5], ['M', 4]]]]);
    B = await oldProduct('White Raven Tee', 'White', [[men, [['S', 3], ['L', 2]]], [women, [['S', 3], ['L', 2]]]]);
    bPic = await addPicture(B);
    bFeatured = (await row(B)).filename;
    await q(`UPDATE product SET "salesCount" = 4, "totalViews" = 10 WHERE id = $1`, [A]);
    await q(`UPDATE product SET "salesCount" = 3, "totalViews" = 7, "ageBadge" = 'kids' WHERE id = $1`, [B]);

    // an order of B (stock taken), an open cart line on B
    const bought = await addToCart(B, { category: women, size: 'S', Quantity: 2 });
    order = await placeOrder([bought.id]);
    openLine = await addToCart(B, { category: men, size: 'L', Quantity: 1 });

    // wishes: one shopper wishes both, another only B
    const both = newShopper();
    await admin.createNewWish({ productId: await slugOf(A), customerEmail: both });
    await admin.createNewWish({ productId: await slugOf(B), customerEmail: both });
    await admin.createNewWish({ productId: await slugOf(B), customerEmail: newShopper() });

    const [s] = await q(
      `INSERT INTO "home-section" (title, "productIds") VALUES ('Raven', $1::int[]) RETURNING id`,
      [[B, 99999, A]],
    );
    section = Number(s.id);
    await expectVariantsOk();
  });

  it('suggests them as one design', async () => {
    const groups = await combine.suggestions();
    const g = groups.find((x) => x.products.some((p) => p.id === A));
    expect(g.design).toBe('raven tee');
    expect(g.products.map((p) => p.id).sort()).toEqual([A, B].sort());
    expect(g.suggestedMainId).toBe(A); // the better seller
  });

  it('preview: White moves over, nothing to recount, no price change; changes nothing', async () => {
    const before = await snapshot();
    preview = await combine.preview({ mainId: A, otherIds: [B] });
    expect(preview.blockers).toEqual([]);
    expect(preview.newColours).toEqual([{ colour: 'White', fromProductId: B }]);
    expect(preview.differing).toEqual([]);
    expect(preview.needsPriceConsent).toBe(false);
    expect(preview.products.map((p) => p.id)).toEqual([A, B]);
    expect(await snapshot()).toEqual(before);
  });

  let salesBefore: number;
  it('combines', async () => {
    salesBefore = (await row(A)).salesCount + (await row(B)).salesCount;
    const out = await doCombine(A, [B]);
    res = out.res;
    expect(res.applied).toMatchObject({ orderLines: 1, openCartLines: 1, wishes: 1, homeSections: 1 });
    expect(out.audit.action).toBe('products.combine');
    await expectVariantsOk();
  });

  it('the main product sells both colours with their own stock (S 3-2 sold = 1)', async () => {
    expect(await grid(A)).toEqual([
      ['Black', 'M', 4],
      ['Black', 'S', 5],
      ['White', 'L', 2],
      ['White', 'S', 1],
    ]);
    const a = await row(A);
    expect(a.colourCount).toBe(2);
    expect([...a.colourIds].sort()).toEqual([color.Black, color.White].sort());
    expect(a.colorId).toBe(color.Black);
    expect(a.salesCount).toBe(salesBefore); // 4 + 3 + B's order placed above
    expect(a.totalViews).toBe(17);
    expect(a.ageBadge).toBe('kids'); // A had no badge: it takes B's
    expect(a.publishable).toBe(true);
    expect(a.ifStock).toBe(true);
  });

  it('it is listed where B was (Men and Women), and the old rows show the shared stock', async () => {
    const rows = await q(
      `SELECT "categoryId", s.name AS size, quantity FROM product_size_category p
         JOIN size s ON s.id = p."sizeId" WHERE "productId" = $1 ORDER BY "categoryId", s.name`,
      [A],
    );
    expect(rows.map((r) => [r.categoryId === men ? 'men' : 'women', r.size, r.quantity])).toEqual([
      ['men', 'L', 2],
      ['men', 'M', 4],
      ['men', 'S', 6],
      ['women', 'L', 2],
      ['women', 'M', 4], // every type lists every size
      ['women', 'S', 6],
    ]);
  });

  it("B's featured image and photos are White's photos on the product page", async () => {
    const details: any = await admin.getProductDetails(await slugOf(A));
    const white = details.colours.find((c) => c.name === 'White');
    expect(white.pictures.map((p) => p.filename)).toEqual([bFeatured, bPic.file]);
    const black = details.colours.find((c) => c.name === 'Black');
    expect(black.pictures).toEqual([]);
  });

  it('B is hidden, empty, and its page points at A', async () => {
    const b = await row(B);
    expect(b).toMatchObject({ publishable: false, ifStock: false, mergedIntoId: A });
    expect(b.mergedAt).not.toBeNull();
    expect(Number((await q(`SELECT count(*) n FROM product_variant WHERE "productId" = $1`, [B]))[0].n)).toBe(0);
    expect(Number((await q(`SELECT count(*) n FROM product_size_category WHERE "productId" = $1`, [B]))[0].n)).toBe(0);
    const details: any = await admin.getProductDetails(await slugOf(B));
    expect(details.mergedInto).toEqual({ id: A, slug: await slugOf(A), name: 'Black Raven Tee' });
    // admin product lists leave it out
    expect((await admin.viewAllProducts({})).map((p) => p.id)).not.toContain(B);
    expect((await combine.history()).map((h) => [h.id, h.mergedIntoId])).toContainEqual([B, A]);
  });

  it('the open cart line still checks out, from the main product\'s White stock', async () => {
    const line = (await q(`SELECT "productId", "variantId" FROM cart WHERE id = $1`, [openLine.id]))[0];
    expect(line).toEqual({ productId: A, variantId: await variantId(A, 'White', 'L') });
    await placeOrder([openLine.id]);
    expect(await grid(A)).toContainEqual(['White', 'L', 1]);
    await expectVariantsOk();
  });

  it("cancelling B's old order puts its stock back into A's White S", async () => {
    await cancel(order.trackingToken);
    expect(await grid(A)).toContainEqual(['White', 'S', 3]);
    await expectVariantsOk();
  });

  it('wishes moved without duplicates; the home row shows A once', async () => {
    const wishes = await q(`SELECT "productId", "customerId" FROM "wish-list" ORDER BY id`);
    expect(wishes.every((w) => w.productId === A)).toBe(true);
    expect(new Set(wishes.map((w) => w.customerId)).size).toBe(wishes.length);
    expect(wishes).toHaveLength(2);
    expect((await q(`SELECT "productIds" FROM "home-section" WHERE id = $1`, [section]))[0].productIds).toEqual([A, 99999]);
  });

  it('a wish from an old cached page of B is saved on A', async () => {
    const w: any = await admin.createNewWish({ productId: await slugOf(B), customerEmail: newShopper() });
    expect(w.product.id).toBe(A);
  });

  it('B cannot be bought, edited, restocked, published or combined again', async () => {
    await expect(addToCart(B, { category: men, size: 'S' })).rejects.toMatchObject({ status: 409 });
    await expect(admin.publishProduct(B, true)).rejects.toMatchObject({ status: 409 });
    await expect(
      admin.updateProductWithVariants(B, { ifStock: 'true', variants: '{}' }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(admin.updateVariantStock(B, { '1': 1 })).rejects.toMatchObject({ status: 409 });
    await expect(admin.addProductPicturesFor(B, null, ['x.png'])).rejects.toMatchObject({ status: 409 });
    const p = await combine.preview({ mainId: A, otherIds: [B] });
    expect(p.blockers).toEqual([expect.stringMatching(/already combined/)]);
    // no longer suggested
    const groups = await combine.suggestions();
    expect(groups.some((g) => g.products.some((x) => x.id === B))).toBe(false);
  });

  it('the next boot has nothing to do', async () => {
    await expectBootNoOp();
    await expectVariantsOk();
  });
});

describe('the same colour: Men and Women uploads of one design', () => {
  let A: number;
  let B: number;
  let bLine: any;

  beforeAll(async () => {
    A = await oldProduct('Doomsday Hoodie (Men)', 'Black', [[men, [['S', 5], ['M', 4], ['L', 2]]]]);
    B = await oldProduct('Doomsday Hoodie (Women)', 'Black', [[women, [['S', 3], ['M', 4], ['XL', 6]]]]);
    bLine = await addToCart(B, { category: women, size: 'S', Quantity: 1 });
  });

  it('preview lists the sizes to recount', async () => {
    const p = await combine.preview({ mainId: A, otherIds: [B] });
    expect(p.newColours).toEqual([]);
    expect(p.sharedColours).toEqual([{ colour: 'Black', productIds: [A, B] }]);
    expect(p.differing).toEqual([
      { colour: 'Black', size: 'S', copies: [{ productId: A, stock: 5 }, { productId: B, stock: 3 }], result: 5 },
    ]);
  });

  it('each size keeps the HIGHEST number; a size only B had comes over', async () => {
    const { res } = await doCombine(A, [B]);
    expect(res.differing).toHaveLength(1);
    expect(await grid(A)).toEqual([
      ['Black', 'L', 2],
      ['Black', 'M', 4],
      ['Black', 'S', 5],
      ['Black', 'XL', 6],
    ]);
    expect((await row(A)).colourCount).toBe(1);
    await expectVariantsOk();
  });

  it("B's cart line now sells from A's Black S", async () => {
    const line = (await q(`SELECT "productId", "variantId" FROM cart WHERE id = $1`, [bLine.id]))[0];
    expect(line).toEqual({ productId: A, variantId: await variantId(A, 'Black', 'S') });
    // B's colour row stays, retired and empty
    const rows = await q(`SELECT retired FROM product_color WHERE "productId" = $1`, [B]);
    expect(rows).toEqual([{ retired: true }]);
    await expectBootNoOp();
  });
});

describe('prices', () => {
  it('a different price needs consent; refused without it, nothing changed', async () => {
    const A = await oldProduct('Signal Tee', 'Black', [[men, [['S', 2]]]]);
    const B = await oldProduct('White Signal Tee', 'White', [[men, [['S', 2]]]], { sellingPrice: 1200 });
    const p = await combine.preview({ mainId: A, otherIds: [B] });
    expect(p.needsPriceConsent).toBe(true);
    expect(p.priceChanges).toEqual([{ productId: B, size: 'S', sizeId: size.S, from: 1200, to: 1000 }]);

    const before = await snapshot();
    await expect(
      combine.combine({ mainId: A, otherIds: [B], fingerprint: p.fingerprint }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await snapshot()).toEqual(before);

    await combine.combine({ mainId: A, otherIds: [B], fingerprint: p.fingerprint, acceptPriceChanges: true });
    // White S now sells at the main product's price
    const c = await addToCart(A, { category: men, variantId: await variantId(A, 'White', 'S') });
    const o = await placeOrder([c.id]);
    const line = (await q(`SELECT "totalPrice" FROM cart WHERE id = $1`, [c.id]))[0];
    expect(Number(line.totalPrice)).toBe(1000);
    expect(o).toBeDefined();
    await expectVariantsOk();
  });

  it('a size only the other product had keeps its price', async () => {
    const A = await oldProduct('Orbit Tee', 'Black', [[men, [['S', 2]]]]);
    const B = await oldProduct('White Orbit Tee', 'White', [[men, [['XL', 2]]]], { sellingPrice: 1300 });
    const { res } = await doCombine(A, [B]);
    expect(res.needsPriceConsent).toBe(false);
    const xl = (await q(`SELECT "priceOverride" FROM product_variant WHERE id = $1`, [await variantId(A, 'White', 'XL')]))[0];
    expect(xl.priceOverride).toBe(1300);
    const a = await row(A);
    expect([a.priceFrom, a.priceTo]).toEqual([1000, 1300]);
    await expectVariantsOk();
  });
});

describe('refusals change nothing', () => {
  it('a change since the preview', async () => {
    const A = await oldProduct('Drift Tee', 'Black', [[men, [['S', 2]]]]);
    const B = await oldProduct('White Drift Tee', 'White', [[men, [['S', 2]]]]);
    const p = await combine.preview({ mainId: A, otherIds: [B] });
    await q(`UPDATE product SET "sellingPrice" = 1100 WHERE id = $1`, [B]);
    const before = await snapshot();
    await expect(
      combine.combine({ mainId: A, otherIds: [B], fingerprint: p.fingerprint, acceptPriceChanges: true }),
    ).rejects.toThrow(/changed since you reviewed/);
    expect(await snapshot()).toEqual(before);
  });

  it('but a stock change since the preview is fine (the highest is taken at combine time)', async () => {
    const A = await oldProduct('Ember Tee', 'Black', [[men, [['S', 2]]]]);
    const B = await oldProduct('Ember Tee Women', 'Black', [[women, [['S', 5]]]]);
    const p = await combine.preview({ mainId: A, otherIds: [B] });
    const c = await addToCart(B, { category: women, size: 'S', Quantity: 2 });
    await placeOrder([c.id]); // B S 5 -> 3, still above A's 2
    await combine.combine({ mainId: A, otherIds: [B], fingerprint: p.fingerprint });
    expect(await grid(A)).toEqual([['Black', 'S', 3]]);
    await expectVariantsOk();
  });

  it('a product without a colour next to coloured ones, and a Couples product', async () => {
    const A = await oldProduct('Plain Tee', 'Black', [[men, [['S', 2]]]]);
    const B = await oldProduct('Plain Tee Women', 'Black', [[women, [['S', 2]]]]);
    await q(`UPDATE product_color SET "colorId" = NULL WHERE "productId" = $1`, [B]);
    await q(`UPDATE product SET "colorId" = NULL WHERE id = $1`, [B]);
    await admin.refreshProductSummary(ds.manager, [B]); // as the form would
    const C = await oldProduct('Plain Couple Tee', 'Red', [[couplesType, [['S', 2]]]]);
    const p = await combine.preview({ mainId: A, otherIds: [B, C] });
    expect(p.blockers).toEqual([expect.stringMatching(/Couples/)]);
    const p2 = await combine.preview({ mainId: A, otherIds: [B] });
    expect(p2.blockers).toEqual([expect.stringMatching(/has no colour/)]);
    const before = await snapshot();
    await expect(
      combine.combine({ mainId: A, otherIds: [B], fingerprint: p2.fingerprint }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await snapshot()).toEqual(before);
  });

  it('a failing safety check rolls everything back', async () => {
    const A = await oldProduct('Vault Tee', 'Black', [[men, [['S', 2]]]]);
    const B = await oldProduct('White Vault Tee', 'White', [[men, [['S', 2]]]]);
    await addToCart(B, { category: men, size: 'S' });
    const p = await combine.preview({ mainId: A, otherIds: [B] });
    const before = await snapshot();
    const spy = jest
      .spyOn(combine as any, 'verify')
      .mockRejectedValueOnce(new Error('simulated failure'));
    await expect(
      combine.combine({ mainId: A, otherIds: [B], fingerprint: p.fingerprint }),
    ).rejects.toThrow('simulated failure');
    spy.mockRestore();
    expect(await snapshot()).toEqual(before);
    await expectVariantsOk();
  });

  it('bad requests', async () => {
    await expect(combine.preview({ mainId: 1, otherIds: [] })).rejects.toMatchObject({ status: 400 });
    await expect(combine.preview({ mainId: 1, otherIds: [1] })).rejects.toMatchObject({ status: 400 });
    await expect(combine.preview({ mainId: 'x', otherIds: [2] })).rejects.toMatchObject({ status: 400 });
    await expect(
      combine.combine({ mainId: 1, otherIds: [2] }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('three products and a chain', () => {
  it('two others with the same new colour fold into one (highest), and a later combine redirects through', async () => {
    const A = await oldProduct('Nova Tee', 'Black', [[men, [['S', 5]]]]);
    const B = await oldProduct('White Nova Tee', 'White', [[men, [['S', 6], ['M', 1]]]]);
    const C = await oldProduct('White Nova Tee Women', 'White', [[women, [['S', 2]]]]);
    const { res } = await doCombine(A, [B, C]);
    expect(res.differing).toEqual([
      { colour: 'White', size: 'S', copies: [{ productId: B, stock: 6 }, { productId: C, stock: 2 }], result: 6 },
    ]);
    expect(await grid(A)).toEqual([
      ['Black', 'S', 5],
      ['White', 'M', 1],
      ['White', 'S', 6],
    ]);
    await expectVariantsOk();

    // A itself is later combined into D: B's old link goes to D
    const D = await oldProduct('Red Nova Tee', 'Red', [[men, [['S', 1]]]]);
    await doCombine(D, [A]);
    const details: any = await admin.getProductDetails(await slugOf(B));
    expect(details.mergedInto.id).toBe(D);
    expect(await grid(D)).toEqual([
      ['Red', 'S', 1],
      ['Black', 'S', 5],
      ['White', 'M', 1],
      ['White', 'S', 6],
    ]);
    await expectVariantsOk();
    await expectBootNoOp();
  });
});

describe('combining while orders come in', () => {
  it('stays consistent: every unit is accounted for', async () => {
    const A = await oldProduct('Pulse Tee', 'Black', [[men, [['S', 5]]]]);
    const B = await oldProduct('Pulse Tee Women', 'Black', [[women, [['S', 10]]]]);
    const lines = [];
    for (let i = 0; i < 4; i++) lines.push(await addToCart(B, { category: women, size: 'S', Quantity: 1 }));
    const p = await combine.preview({ mainId: A, otherIds: [B] });
    const results = await Promise.allSettled([
      combine.combine({ mainId: A, otherIds: [B], fingerprint: p.fingerprint }),
      ...lines.map((l) => placeOrder([l.id])),
    ]);
    if (results[0].status === 'rejected') throw (results[0] as PromiseRejectedResult).reason;
    const sold = results.slice(1).filter((r) => r.status === 'fulfilled').length;
    // B's 10 (above A's 5, so B's number is kept): 10 minus whatever B
    // sold before the combine took the highest, or 10 minus what the shared
    // stock sold after (4 sales never take B below A's 5). Either way: 10 - sold.
    expect(await grid(A)).toEqual([['Black', 'S', 10 - sold]]);
    const all = await q(`SELECT "productId" FROM cart WHERE id = ANY($1::int[])`, [lines.map((l) => l.id)]);
    expect(all.every((l) => l.productId === A)).toBe(true);
    await expectVariantsOk();
  });
});

describe('every type lists every size (Adult S-M + Big Boss XL)', () => {
  let adult: number;
  let bigBoss: number;
  let A: number;
  let B: number;

  beforeAll(async () => {
    const [sub] = await q(`SELECT "categoryId" AS id FROM "sub-sub-category" WHERE id = $1`, [men]);
    [{ id: adult }] = await q(`INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Adult', $1) RETURNING id`, [sub.id]);
    [{ id: bigBoss }] = await q(`INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Big Boss', $1) RETURNING id`, [sub.id]);
    A = await oldProduct('Titan Tee', 'Black', [[adult, [['S', 4], ['M', 3]]]]);
    B = await oldProduct('Titan Tee Big Boss', 'Black', [[bigBoss, [['XL', 2]]]]);
  });

  const listed = async (productId: number) =>
    (
      await q(
        `SELECT t.name AS type, s.name AS size, l.quantity FROM product_size_category l
           JOIN "sub-sub-category" t ON t.id = l."categoryId" JOIN size s ON s.id = l."sizeId"
          WHERE l."productId" = $1 ORDER BY t.name, s.name`,
        [productId],
      )
    ).map((r) => [r.type, r.size, r.quantity]);

  it('preview says which sizes each type gets', async () => {
    const p = await combine.preview({ mainId: A, otherIds: [B] });
    expect(p.blockers).toEqual([]);
    expect(p.addedSizes).toEqual([
      { type: 'Adult', sizes: ['XL'] },
      { type: 'Big Boss', sizes: ['S', 'M'] },
    ]);
    expect(p.moves.addedListings).toBe(3);
  });

  it('after combining both types sell S, M and XL with the shared stock', async () => {
    await doCombine(A, [B]);
    expect(await listed(A)).toEqual([
      ['Adult', 'M', 3],
      ['Adult', 'S', 4],
      ['Adult', 'XL', 2],
      ['Big Boss', 'M', 3],
      ['Big Boss', 'S', 4],
      ['Big Boss', 'XL', 2],
    ]);
    await expectVariantsOk();
    await expectBootNoOp();
  });

  it('a shopper can buy S under Big Boss and XL under Adult, from one shared stock', async () => {
    const c1 = await addToCart(A, { category: bigBoss, size: 'S', Quantity: 1 });
    const c2 = await addToCart(A, { category: adult, size: 'XL', Quantity: 1 });
    await placeOrder([c1.id]);
    await placeOrder([c2.id]);
    expect(await grid(A)).toEqual([
      ['Black', 'M', 3],
      ['Black', 'S', 3],
      ['Black', 'XL', 1],
    ]);
    expect((await listed(A)).filter((r) => r[1] === 'S')).toEqual([
      ['Adult', 'S', 3],
      ['Big Boss', 'S', 3],
    ]);
    await expectVariantsOk();
  });
});

describe('the admin picks the photos', () => {
  let A: number;
  let B: number;
  let aFeatured: string;
  let bFeatured: string;
  let a1: { id: number; file: string };
  let b1: { id: number; file: string };
  let b2: { id: number; file: string };
  let preview: any;

  beforeAll(async () => {
    A = await oldProduct('Black Comet Tee', 'Black', [[men, [['S', 2]]]]);
    B = await oldProduct('White Comet Tee', 'White', [[men, [['S', 2]]]]);
    a1 = await addPicture(A);
    b1 = await addPicture(B);
    b2 = await addPicture(B);
    aFeatured = (await row(A)).filename;
    bFeatured = (await row(B)).filename;
    preview = await combine.preview({ mainId: A, otherIds: [B] });
  });

  it('preview offers every photo once, the main card photo locked', () => {
    expect(preview.photos.map((p) => [p.filename, p.locked])).toEqual([
      [aFeatured, true],
      [a1.file, false],
      [bFeatured, false],
      [b1.file, false],
      [b2.file, false],
    ]);
  });

  it('refuses to drop the main card photo or a photo of another product; nothing changed', async () => {
    const before = await snapshot();
    await expect(
      combine.combine({ mainId: A, otherIds: [B], fingerprint: preview.fingerprint, dropPhotos: [aFeatured] }),
    ).rejects.toThrow(/featured photo always stays/);
    await expect(
      combine.combine({ mainId: A, otherIds: [B], fingerprint: preview.fingerprint, dropPhotos: ['not-here.png'] }),
    ).rejects.toThrow(/not photos of these products/);
    await expect(
      combine.combine({ mainId: A, otherIds: [B], fingerprint: preview.fingerprint, dropPhotos: 'x' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      combine.combine({ mainId: A, otherIds: [B], fingerprint: preview.fingerprint, dropPhotos: [5] }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await snapshot()).toEqual(before);
  });

  it('unticked photos are left out (the files stay on disk), the rest show', async () => {
    const res = await combine.combine({
      mainId: A,
      otherIds: [B],
      fingerprint: preview.fingerprint,
      dropPhotos: [a1.file, bFeatured, b1.file],
    });
    expect(res.audit.changes.droppedPhotos).toEqual([a1.file, bFeatured, b1.file]);
    const details: any = await admin.getProductDetails(await slugOf(A));
    const all = details.colours.flatMap((c) => c.pictures.map((p) => p.filename));
    const own = (await q(`SELECT filename FROM "product-pictures" WHERE "productId" = $1 ORDER BY id`, [A])).map(
      (r) => r.filename,
    );
    expect([...all, ...own]).toContain(b2.file);
    for (const gone of [a1.file, bFeatured, b1.file]) {
      expect([...all, ...own]).not.toContain(gone);
      expect(fs.existsSync(join(UPLOADS, gone))).toBe(true);
    }
    expect((await row(A)).filename).toBe(aFeatured);
    await expectVariantsOk();
  });
});

describe('suggestions', () => {
  it('"not the same" hides a group until another product joins it', async () => {
    const A = await oldProduct('Black Glyph Tee', 'Black', [[men, [['S', 1]]]]);
    const B = await oldProduct('White Glyph Tee', 'White', [[men, [['S', 1]]]]);
    const has = async (ids: number[]) =>
      (await combine.suggestions()).some((g) => g.products.map((p) => p.id).sort().join() === [...ids].sort().join());
    expect(await has([A, B])).toBe(true);
    await combine.dismiss([B, A]);
    expect(await has([A, B])).toBe(false);
    const C = await oldProduct('Red Glyph Tee', 'Red', [[men, [['S', 1]]]]);
    expect(await has([A, B, C])).toBe(true);
  });

  it('sameColour: only products with the same colours, read from their live colour rows', async () => {
    const A = await oldProduct('Black Zephyr Tee', 'Black', [[men, [['S', 1]]]]);
    const B = await oldProduct('Zephyr Tee Women', 'Black', [[women, [['M', 1]]]]);
    const C = await oldProduct('White Zephyr Tee', 'White', [[men, [['S', 1]]]]);
    const D = await oldProduct('Zephyr Tee', 'Black', [[men, [['L', 1]]]]);
    // D's colour was changed to White in the product form: its colour row says
    // White, though the old product.colorId still says Black
    await q(`UPDATE product_color SET "colorId" = $1 WHERE "productId" = $2`, [color.White, D]);
    const groupsOf = async (sameColour?: boolean) =>
      (await combine.suggestions(sameColour === undefined ? undefined : { sameColour }))
        .filter((g) => g.design === 'zephyr tee')
        .map((g) => g.products.map((p) => p.id).sort((a, b) => a - b));
    // default (filter off): unchanged, all colours together
    expect(await groupsOf()).toEqual([[A, B, C, D].sort((a, b) => a - b)]);
    expect(await groupsOf(false)).toEqual([[A, B, C, D].sort((a, b) => a - b)]);
    // filter on: Black (Men + Women) and White apart
    expect((await groupsOf(true)).sort((x, y) => x[0] - y[0])).toEqual([[A, B], [C, D]]);
  });

  it('search finds products by name or id, not combined ones', async () => {
    const found = await combine.search('Raven');
    expect(found.map((p) => p.name)).toEqual(['Black Raven Tee']);
  });
});
