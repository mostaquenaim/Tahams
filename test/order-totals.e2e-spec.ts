/* Order totals after cancel/return: end-to-end checks against a real
 * Postgres database, through the real AdminService methods behind
 *   POST  /admin/add-to-buy                         (checkout)
 *   POST  /admin/confirm-return-or-cancellation     (customer request)
 *   PATCH /admin/approve-request                    (admin approves)
 *   PATCH /admin/update-buying-history-status-by-token (Cancelled/Returned)
 *   PATCH /admin/update-history/:token
 *
 * Database: <DB_NAME from .env>_totals_e2e (or TOTALS_E2E_DB_NAME), created
 * if missing and WIPED on every run. Refuses names not ending in _e2e /
 * _test and non-local hosts.
 *
 *   npm run test:totals
 */
import 'reflect-metadata';
import { join } from 'path';
import { HttpException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import * as dotenv from 'dotenv';
import { Client } from 'pg';

import type { AdminService as AdminServiceType } from 'src/Admin/Services/admin.service';

jest.setTimeout(5 * 60 * 1000);

const envFile =
  dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.TOTALS_E2E_DB_NAME || `${BASE_DB}_totals_e2e`;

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
process.env.DB_NAME = TEST_DB; // before AppModule is imported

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
const q = (sql: string, params?: any[]) => ds.query(sql, params);

let men: number;
let colorId: number;
let sizeS: number;

/* ---------------- helpers ---------------- */

let productN = 0;
/** A product with one stock row (men, S). Price 999 -10% +5% = 949.05, charged 950 a unit (whole taka). */
async function product(
  stock = 50,
  price = { sellingPrice: 999, discountPercentage: 10, vatPercentage: 5 },
) {
  productN += 1;
  const slug = `totals-e2e-${productN}`;
  const [p] = await q(
    `INSERT INTO product (name, "serialNo", description, "colorId", "sellingPrice", "discountPercentage", "vatPercentage", "productId", "ifStock", publishable)
     VALUES ($1, $2, 'e2e', $3, $4, $5, $6, $7, true, true) RETURNING id`,
    [
      `Tee ${productN}`,
      `T-${productN}`,
      colorId,
      price.sellingPrice,
      price.discountPercentage,
      price.vatPercentage,
      slug,
    ],
  );
  const [r] = await q(
    `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity) VALUES ($1, $2, $3, $4) RETURNING id`,
    [p.id, men, sizeS, stock],
  );
  return { id: p.id as number, slug, psc: r.id as number };
}

let shopperN = 0;
const newShopper = () => `totals${++shopperN}@test.local`;

const cartLine = async (slug: string, qty: number, email: string) =>
  (
    (await admin.createNewCart({
      productId: slug,
      category: men,
      size: 'S',
      Quantity: qty,
      colorId,
      customerEmail: email,
    })) as any
  ).id as number;

/** Home delivery inside Dhaka city: fee 80. */
const placeOrder = (carts: number[]) =>
  admin.createNewBuy({
    carts,
    fullName: 'E2E Shopper',
    phone_no: '01712345678',
    address: 'Road 1',
    region: 'Dhaka',
    city: 'Dhaka - North',
    isPickup: false,
    deliveryFee: 80,
    paymentMethodId: 1,
  });

/** An order with one line per qty in `qtys` (each its own product). */
async function orderOf(...qtys: number[]) {
  const who = newShopper();
  const products = [];
  const carts = [];
  for (const n of qtys) {
    const p = await product();
    products.push(p);
    carts.push(await cartLine(p.slug, n, who));
  }
  const order: any = await placeOrder(carts);
  return { who, products, carts, order, token: order.trackingToken as string };
}

const lineOf = async (cartId: number) =>
  (
    await q(
      `SELECT "Quantity", "totalPrice", "orderedQuantity", "orderedTotalPrice", "unitPrice", "restockedQuantity"
         FROM cart WHERE id = $1`,
      [cartId],
    )
  )[0];
const orderRow = async (token: string) =>
  (
    await q(
      `SELECT id, "deliveryFee", "orderedDeliveryFee" FROM "buying-history" WHERE "trackingToken" = $1`,
      [token],
    )
  )[0];
/** What every page shows: sum of line totals + delivery fee. */
const orderTotal = async (token: string) => {
  const [r] = await q(
    `SELECT COALESCE(SUM(c."totalPrice"), 0)::int AS items, h."deliveryFee" AS fee
       FROM "buying-history" h LEFT JOIN cart c ON c."historyId" = h.id
      WHERE h."trackingToken" = $1 GROUP BY h.id`,
    [token],
  );
  return Number(r.items) + Number(r.fee);
};
const stockOf = async (pscId: number) =>
  (
    await q(`SELECT quantity FROM product_size_category WHERE id = $1`, [pscId])
  )[0].quantity;

const request = async (
  o: { who: string; token: string },
  cartId: number,
  quantity: number,
) =>
  (
    await admin.confirmReturnOrCancellation(
      [{ cartId, quantity }],
      'Too big',
      o.token,
      o.who,
    )
  ).createdReturns[0];
const approve = (id: number) => admin.updateApproveReq(id) as Promise<any>;
const returnRow = async (id: number) =>
  (
    await q(
      `SELECT "isApproved", "unitsRemoved", "amountRemoved" FROM "returnORcancel" WHERE id = $1`,
      [id],
    )
  )[0];

const setStatus = (token: string, updates: any) =>
  admin.updateBuyingHistoryStatusByToken(token, updates);
const cancel = (token: string) =>
  setStatus(token, {
    dateKey: 'cancelDate',
    statusName: 'Cancelled',
    cancelDate: new Date().toISOString(),
  });
const dropOff = (token: string) =>
  setStatus(token, {
    dateKey: 'droppedOffDate',
    statusName: 'Dropped off',
    droppedOffDate: new Date().toISOString(),
  });
const markReturned = (token: string) =>
  setStatus(token, {
    dateKey: 'returnDate',
    statusName: 'Returned',
    returnDate: new Date().toISOString(),
  });

async function expectHttp(p: Promise<any>, status: number, message: RegExp) {
  let err: any;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(HttpException);
  expect(err.getStatus()).toBe(status);
  expect(err.message).toMatch(message);
}

/* ---------------- setup ---------------- */

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const { AdminService } = await import('src/Admin/Services/admin.service');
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
  [{ id: sizeS }] = await q(
    `INSERT INTO size (name) VALUES ('S') RETURNING id`,
  );
  [{ id: colorId }] = await q(
    `INSERT INTO colors (name, "colorCode") VALUES ('Black', '#000') RETURNING id`,
  );
  await q(
    `INSERT INTO "delivery-status" (id, name) VALUES (1, 'Pending'), (2, 'Processing'), (5, 'Dropped off'), (7, 'Cancelled'), (8, 'Product Returned')`,
  );
  await q(
    `INSERT INTO "payment-method" (id, name) VALUES (1, 'Cash on delivery'), (8, 'Pay at pickup')`,
  );
});

afterAll(async () => {
  await app?.close();
});

/* ---------------- checkout ---------------- */

describe('checkout', () => {
  it('saves the line as ordered; whole-taka unit (949.05 -> 950) x 3 = 2850', async () => {
    const o = await orderOf(3);
    const l = await lineOf(o.carts[0]);
    expect(l).toMatchObject({
      Quantity: 3,
      totalPrice: 2850,
      orderedQuantity: 3,
      orderedTotalPrice: 2850,
    });
    expect(l.unitPrice).toBe(950); // 949.05 rounded up to whole taka
    expect(await orderTotal(o.token)).toBe(2850 + 80);
  });
});

/* ---------------- approving a request ---------------- */

describe('approving a cancel/return request', () => {
  it('lowers the line total by the units taken off, rounded like checkout', async () => {
    const o = await orderOf(3);
    const r = await request(o, o.carts[0], 1);
    const res = await approve(r.id);
    expect(res).toMatchObject({
      isApproved: true,
      unitsRemoved: 1,
      amountRemoved: 950, // 2850 -> 950 x 2 = 1900
      totalUpdated: true,
      deliveryFeeDropped: false,
    });
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 2,
      totalPrice: 1900,
      orderedQuantity: 3,
      orderedTotalPrice: 2850,
    });
    expect(await orderTotal(o.token)).toBe(1900 + 80);
    expect(await returnRow(r.id)).toEqual({
      isApproved: true,
      unitsRemoved: 1,
      amountRemoved: 950,
    });
  });

  it('two approvals in a row end at the same price as one approval of both', async () => {
    const a = await orderOf(3);
    await approve((await request(a, a.carts[0], 1)).id);
    await approve((await request(a, a.carts[0], 1)).id);
    expect((await lineOf(a.carts[0])).totalPrice).toBe(950); // 950 x 1

    const b = await orderOf(3);
    await approve((await request(b, b.carts[0], 2)).id);
    expect((await lineOf(b.carts[0])).totalPrice).toBe(950);
  });

  it('approving again is refused and changes nothing', async () => {
    const o = await orderOf(3);
    const r = await request(o, o.carts[0], 1);
    await approve(r.id);
    await expectHttp(approve(r.id), 409, /already approved/);
    expect((await lineOf(o.carts[0])).totalPrice).toBe(1900);
  });

  it('everything taken off before it shipped: items and delivery fee go to 0', async () => {
    const o = await orderOf(2);
    const res = await approve((await request(o, o.carts[0], 2)).id);
    expect(res.deliveryFeeDropped).toBe(true);
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 0,
      totalPrice: 0,
      orderedQuantity: 2,
    });
    expect(await orderRow(o.token)).toMatchObject({
      deliveryFee: 0,
      orderedDeliveryFee: 80,
    });
    expect(await orderTotal(o.token)).toBe(0);
  });

  it('one line of two fully taken off: the fee stays', async () => {
    const o = await orderOf(1, 2);
    await approve((await request(o, o.carts[0], 1)).id);
    expect(await orderRow(o.token)).toMatchObject({
      deliveryFee: 80,
      orderedDeliveryFee: null,
    });
    expect(await orderTotal(o.token)).toBe(1900 + 80);
    // ... and goes once the second line is gone too
    await approve((await request(o, o.carts[1], 2)).id);
    expect(await orderTotal(o.token)).toBe(0);
  });

  it('after the order was dropped off at the courier, returning everything keeps the fee', async () => {
    const o = await orderOf(1);
    await dropOff(o.token);
    const res = await approve((await request(o, o.carts[0], 1)).id);
    expect(res.deliveryFeeDropped).toBe(false);
    expect(await orderRow(o.token)).toMatchObject({
      deliveryFee: 80,
      orderedDeliveryFee: null,
    });
    expect(await orderTotal(o.token)).toBe(80);
  });

  it('booked with the courier (no timeline step yet) also keeps the fee', async () => {
    const o = await orderOf(1);
    const [ci] = await q(
      `INSERT INTO "courier-info" (courier_name) VALUES ('Pathao') RETURNING id`,
    );
    await q(
      `UPDATE "buying-history" SET "courierInfoId" = $1 WHERE "trackingToken" = $2`,
      [ci.id, o.token],
    );
    await approve((await request(o, o.carts[0], 1)).id);
    expect((await orderRow(o.token)).deliveryFee).toBe(80);
  });

  it('a request for more than is left only takes what is left', async () => {
    const o = await orderOf(3);
    const r1 = await request(o, o.carts[0], 2);
    const r2 = await request(o, o.carts[0], 2);
    await approve(r1.id);
    const res = await approve(r2.id);
    expect(res.unitsRemoved).toBe(1);
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 0,
      totalPrice: 0,
    });
    expect(await orderTotal(o.token)).toBe(0);
  });

  it('still puts the units back in stock', async () => {
    const o = await orderOf(3);
    const psc = o.products[0].psc;
    expect(await stockOf(psc)).toBe(47);
    await approve((await request(o, o.carts[0], 2)).id);
    expect(await stockOf(psc)).toBe(49);
  });

  it('the dashboard sales figure goes down by the same amount', async () => {
    const before: any = await admin.getDashboardStats();
    const o = await orderOf(3);
    const mid: any = await admin.getDashboardStats();
    expect(mid.totalSales - before.totalSales).toBe(2850 + 80);
    await approve((await request(o, o.carts[0], 1)).id);
    const after: any = await admin.getDashboardStats();
    expect(mid.totalSales - after.totalSales).toBe(950);
  });

  it('the customer order page shows what was ordered next to what is left', async () => {
    const o = await orderOf(3);
    await approve((await request(o, o.carts[0], 1)).id);
    const lines: any[] = await admin.getBuyingHistoryByToken(o.token, o.who);
    expect(lines[0]).toMatchObject({
      Quantity: 2,
      totalPrice: 1900,
      orderedQuantity: 3,
      orderedTotalPrice: 2850,
    });
    expect(lines[0].history).toMatchObject({
      deliveryFee: 80,
      orderedDeliveryFee: null,
    });
  });
});

/* ---------------- whole order Cancelled / Returned ---------------- */

describe('whole order Cancelled / Returned', () => {
  it('cancelled before shipping: every line and the fee to 0, the original kept', async () => {
    const o = await orderOf(3, 1);
    const saved: any = await cancel(o.token);
    for (const [i, n] of [3, 1].entries()) {
      expect(await lineOf(o.carts[i])).toMatchObject({
        Quantity: 0,
        totalPrice: 0,
        orderedQuantity: n,
        restockedQuantity: n,
      });
    }
    expect((await lineOf(o.carts[0])).orderedTotalPrice).toBe(2850);
    expect(await orderRow(o.token)).toMatchObject({
      deliveryFee: 0,
      orderedDeliveryFee: 80,
    });
    expect(saved).toMatchObject({ deliveryFee: 0, orderedDeliveryFee: 80 });
    expect(await orderTotal(o.token)).toBe(0);
    expect(await stockOf(o.products[0].psc)).toBe(50);
  });

  it('returned after shipping: lines to 0, the fee stays', async () => {
    const o = await orderOf(2);
    await dropOff(o.token);
    await markReturned(o.token);
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 0,
      totalPrice: 0,
      orderedQuantity: 2,
    });
    expect(await orderRow(o.token)).toMatchObject({
      deliveryFee: 80,
      orderedDeliveryFee: null,
    });
  });

  it('cancelled after dropping off at the courier: the fee stays', async () => {
    const o = await orderOf(1);
    await dropOff(o.token);
    await cancel(o.token);
    expect(await orderTotal(o.token)).toBe(80);
  });

  it('cancelled after a partial approval: 0, stock fully back exactly once', async () => {
    const o = await orderOf(3);
    await approve((await request(o, o.carts[0], 1)).id);
    await cancel(o.token);
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 0,
      totalPrice: 0,
      orderedQuantity: 3,
      orderedTotalPrice: 2850,
      restockedQuantity: 3,
    });
    expect(await stockOf(o.products[0].psc)).toBe(50);
  });

  it('a pending request on a cancelled order can no longer be approved, and nothing changes', async () => {
    const o = await orderOf(3);
    const r = await request(o, o.carts[0], 1);
    await cancel(o.token);
    await expectHttp(approve(r.id), 409, /already cancelled or returned/);
    expect(await returnRow(r.id)).toMatchObject({
      isApproved: false,
      unitsRemoved: null,
    });
    expect(await stockOf(o.products[0].psc)).toBe(50);
  });

  it('the customer cannot file a request on a cancelled order, or for a line with nothing left', async () => {
    const a = await orderOf(2);
    await cancel(a.token);
    await expectHttp(
      request(a, a.carts[0], 1),
      409,
      /already cancelled or returned/,
    );

    const b = await orderOf(1, 1);
    await approve((await request(b, b.carts[0], 1)).id);
    await expectHttp(
      request(b, b.carts[0], 1),
      400,
      /already been cancelled or returned/,
    );
    await expect(request(b, b.carts[1], 1)).resolves.toBeTruthy();
  });

  it('a status change that is not cancel/return leaves totals alone', async () => {
    const o = await orderOf(3);
    await dropOff(o.token);
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 3,
      totalPrice: 2850,
    });
  });
});

/* ---------------- lines ordered before this change ---------------- */

describe('lines ordered before the original was saved', () => {
  /** Makes a line look like one ordered before this change. */
  const makeOld = (cartId: number) =>
    q(
      `UPDATE cart SET "orderedQuantity" = NULL, "orderedTotalPrice" = NULL, "unitPrice" = NULL WHERE id = $1`,
      [cartId],
    );

  it('never changed by the old code: priced per unit from its total, original saved', async () => {
    const o = await orderOf(3);
    await makeOld(o.carts[0]);
    const res = await approve((await request(o, o.carts[0], 1)).id);
    // 2850 x 2 / 3 = 1900
    expect(res).toMatchObject({ totalUpdated: true, amountRemoved: 950 });
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 2,
      totalPrice: 1900,
      orderedQuantity: 3,
      orderedTotalPrice: 2850,
      unitPrice: null,
    });
  });

  it('already changed by the old approval code: quantity drops, total left as it was', async () => {
    const o = await orderOf(3);
    await makeOld(o.carts[0]);
    // the old code took 1 off and kept the total
    await q(`UPDATE cart SET "Quantity" = 2 WHERE id = $1`, [o.carts[0]]);
    await q(
      `INSERT INTO "returnORcancel" (quantity, "isApproved", reason, "cartId") VALUES (1, true, 'old', $1)`,
      [o.carts[0]],
    );
    const res = await approve((await request(o, o.carts[0], 1)).id);
    expect(res).toMatchObject({
      totalUpdated: false,
      amountRemoved: null,
      unitsRemoved: 1,
    });
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 1,
      totalPrice: 2850,
      orderedQuantity: null,
    });
    // ...but taking the last one off is always 0
    const last = await approve((await request(o, o.carts[0], 1)).id);
    expect(last).toMatchObject({ totalUpdated: true, amountRemoved: 2850 });
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 0,
      totalPrice: 0,
    });
  });

  it('whole-order cancel of an old line saves its original and goes to 0', async () => {
    const o = await orderOf(2);
    await makeOld(o.carts[0]);
    await cancel(o.token);
    expect(await lineOf(o.carts[0])).toMatchObject({
      Quantity: 0,
      totalPrice: 0,
      orderedQuantity: 2,
      orderedTotalPrice: 1900, // 950 x 2
    });
  });
});

/* ---------------- price before discount (order pages) ---------------- */

describe('price before discount, saved at checkout', () => {
  const pricesOf = async (cartId: number) =>
    (
      await q(
        `SELECT "Quantity", "totalPrice", "unitPrice", "regularUnitPrice", "discountPercent"
           FROM cart WHERE id = $1`,
        [cartId],
      )
    )[0];

  it('discounted line: 999 -10% +5% charges 950, before discount 999 +5% = 1049', async () => {
    const o = await orderOf(2);
    expect(await pricesOf(o.carts[0])).toEqual({
      Quantity: 2,
      totalPrice: 1900,
      unitPrice: 950,
      regularUnitPrice: 1049, // 1048.95 rounded up, like the product page
      discountPercent: 10,
    });
  });

  it('no discount: before discount = charged, discount 0', async () => {
    const who = newShopper();
    const p = await product(50, {
      sellingPrice: 999,
      discountPercentage: 0,
      vatPercentage: 5,
    });
    const c = await cartLine(p.slug, 1, who);
    await placeOrder([c]);
    expect(await pricesOf(c)).toMatchObject({
      unitPrice: 1049,
      regularUnitPrice: 1049,
      discountPercent: 0,
    });
  });

  it("size with its own price: both prices use the size's price, not the selling price", async () => {
    const who = newShopper();
    const p = await product(50, {
      sellingPrice: 999,
      discountPercentage: 15,
      vatPercentage: 0,
    });
    const c = await cartLine(p.slug, 1, who);
    const set = await q(
      `UPDATE product_variant SET "priceOverride" = 1199
        WHERE "productId" = $1 AND "categoryId" IS NULL AND NOT retired
        RETURNING id`,
      [p.id],
    );
    // UPDATE ... RETURNING through TypeORM gives [rows, rowCount]
    expect(set[1]).toBe(1);
    await placeOrder([c]);
    // 1199 - 15% = 1019.15 -> 1020 ; before discount 1199
    expect(await pricesOf(c)).toMatchObject({
      unitPrice: 1020,
      regularUnitPrice: 1199,
      discountPercent: 15,
      totalPrice: 1020,
    });
  });

  it('customer order endpoint sends the saved prices, and not the variant', async () => {
    const o = await orderOf(2);
    const [line]: any[] = await admin.getBuyingHistoryByToken(o.token, o.who);
    expect(line).toMatchObject({
      Quantity: 2,
      totalPrice: 1900,
      unitPrice: 950,
      regularUnitPrice: 1049,
      discountPercent: 10,
    });
    expect(line.variant).toBeUndefined();
    expect(line.discountSource).toBeUndefined();
  });

  it('admin order endpoint sends the saved prices and the size price (for old lines)', async () => {
    const o = await orderOf(1);
    const lines: any[] = await admin.getOrderGroupByHistoryId(String(o.order.id));
    expect(lines[0]).toMatchObject({
      unitPrice: 950,
      regularUnitPrice: 1049,
      discountPercent: 10,
    });
    expect(lines[0].variant).toHaveProperty('priceOverride', null);
  });

  it('after a partial cancel the line keeps its unit prices; total = unit x units left', async () => {
    const o = await orderOf(3);
    await approve((await request(o, o.carts[0], 1)).id);
    const [line]: any[] = await admin.getBuyingHistoryByToken(o.token, o.who);
    expect(line).toMatchObject({
      Quantity: 2,
      totalPrice: 1900, // 950 x 2
      orderedTotalPrice: 2850,
      unitPrice: 950,
      regularUnitPrice: 1049,
    });
  });

  it('a discount that changes after the order does not change the saved prices', async () => {
    const o = await orderOf(1);
    await q(
      `UPDATE product SET "sellingPrice" = 1500, "discountPercentage" = 30 WHERE id = $1`,
      [o.products[0].id],
    );
    expect(await pricesOf(o.carts[0])).toMatchObject({
      unitPrice: 950,
      regularUnitPrice: 1049,
      discountPercent: 10,
    });
  });
});

/* ---------------- at the same moment ---------------- */

describe('at the same moment', () => {
  it('approve + whole-order cancel together: no deadlock, ends at 0, stock back once', async () => {
    for (let i = 0; i < 5; i++) {
      const o = await orderOf(3);
      const r = await request(o, o.carts[0], 1);
      const results = await Promise.allSettled([
        approve(r.id),
        cancel(o.token),
      ]);
      // the cancel always succeeds; the approval either ran first or is refused
      expect(results[1].status).toBe('fulfilled');
      if (results[0].status === 'rejected') {
        expect((results[0] as PromiseRejectedResult).reason.message).toMatch(
          /already cancelled or returned/,
        );
      }
      expect(await lineOf(o.carts[0])).toMatchObject({
        Quantity: 0,
        totalPrice: 0,
        restockedQuantity: 3,
      });
      expect(await stockOf(o.products[0].psc)).toBe(50);
      expect(await orderTotal(o.token)).toBe(0);
    }
  });

  it('approvals on two lines of one order together: both apply, the fee drops once', async () => {
    for (let i = 0; i < 5; i++) {
      const o = await orderOf(1, 2);
      const r1 = await request(o, o.carts[0], 1);
      const r2 = await request(o, o.carts[1], 2);
      const results = await Promise.allSettled([
        approve(r1.id),
        approve(r2.id),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      const dropped = results.map((r: any) => r.value.deliveryFeeDropped);
      expect(dropped.filter(Boolean)).toHaveLength(1);
      expect(await orderRow(o.token)).toMatchObject({
        deliveryFee: 0,
        orderedDeliveryFee: 80,
      });
      expect(await orderTotal(o.token)).toBe(0);
    }
  });
});

/* ---------------- update-history ---------------- */

describe('update-history (generic order edit)', () => {
  it('still sets the "checked" tick', async () => {
    const o = await orderOf(1);
    await admin.updateBuyingHistory(o.token, {
      isChecked: true,
      checkedDate: new Date().toISOString(),
    });
    const [h] = await q(
      `SELECT "isChecked" FROM "buying-history" WHERE "trackingToken" = $1`,
      [o.token],
    );
    expect(h.isChecked).toBe(true);
  });

  it('refuses cancel/return dates and the fee (they would skip restock and totals)', async () => {
    const o = await orderOf(1);
    for (const bad of [
      { cancelDate: new Date().toISOString() },
      { returnDate: new Date().toISOString() },
      { deliveryFee: 0 },
      { orderedDeliveryFee: 5 },
      { deliveryStatus: { id: 7 } },
    ]) {
      await expectHttp(
        admin.updateBuyingHistory(o.token, bad),
        400,
        /can't be changed here/,
      );
    }
    expect(await orderTotal(o.token)).toBe(950 + 80);
  });
});
