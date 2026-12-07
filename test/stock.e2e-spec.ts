/* Stock at checkout: end-to-end checks against a real Postgres database.
 *
 * Boots the real app on a THROWAWAY database and places orders through the
 * real AdminService.createNewBuy (the code behind POST /admin/add-to-buy):
 *
 *   - two cart lines of the same size can't together exceed the stock
 *   - an item that sells out after it was added to the cart is refused
 *   - two orders at the same moment for the last unit: exactly one wins
 *   - a multi-line order where only a later line fails changes NOTHING
 *   - 0 = sold out; a size the category doesn't have is refused
 *   - products without sizes use their size-less stock row (not size "S")
 *   - opposite-order concurrent orders don't deadlock
 *   - the cart quantity check follows the same rules
 *
 * Every refused order is checked for side effects: no order row, carts
 * still unbought, stock unchanged, sales count unchanged.
 *
 * Database: <DB_NAME from .env>_stock_e2e (or STOCK_E2E_DB_NAME), created if
 * missing and WIPED on every run. Refuses names not ending in _e2e / _test
 * and non-local hosts.
 *
 *   npm run test:stock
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
const TEST_DB = process.env.STOCK_E2E_DB_NAME || `${BASE_DB}_stock_e2e`;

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
let women: number;
let colorId: number;
const size: Record<string, number> = {};

/* ---------------- helpers ---------------- */

let productN = 0;
/** A product with the given stock rows; returns ids. */
async function product(rows: [number, string | null, number][]) {
  productN += 1;
  const slug = `stock-e2e-${productN}`;
  const [p] = await q(
    `INSERT INTO product (name, "serialNo", description, "colorId", "sellingPrice", "productId", "ifStock", publishable)
     VALUES ($1, $2, 'e2e', $3, 1000, $4, true, true) RETURNING id`,
    [`Tee ${productN}`, `S-${productN}`, colorId, slug],
  );
  const stock: Record<string, number> = {};
  for (const [cat, s, qty] of rows) {
    const [r] = await q(
      `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity) VALUES ($1, $2, $3, $4) RETURNING id`,
      [p.id, cat, s === null ? null : size[s], qty],
    );
    stock[`${cat === men ? 'men' : 'women'}:${s ?? '-'}`] = r.id;
  }
  return { id: p.id as number, slug, stock };
}

let shopperN = 0;
const newShopper = () => `shopper${++shopperN}@test.local`;

/** A cart line exactly as POST /admin/add-to-cart creates it. */
async function cartLine(
  slug: string,
  category: number | undefined,
  sizeName: string | undefined,
  qty: number,
  email: string,
) {
  const c: any = await admin.createNewCart({
    productId: slug,
    category,
    size: sizeName,
    Quantity: qty,
    colorId,
    customerEmail: email,
  });
  return c.id as number;
}

/** Places an order exactly as POST /admin/add-to-buy does (pickup, so fee 0). */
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
  });

const stockOf = async (pscId: number) =>
  (
    await q(`SELECT quantity FROM product_size_category WHERE id = $1`, [pscId])
  )[0].quantity;
const orderCount = async () =>
  Number((await q(`SELECT count(*) n FROM "buying-history"`))[0].n);
const bought = async (cartIds: number[]) =>
  (
    await q(
      `SELECT id, "isBought", "historyId" FROM cart WHERE id = ANY($1::int[]) ORDER BY id`,
      [cartIds],
    )
  ).map((r) => [r.isBought, r.historyId]);
const salesCount = async (productId: number) =>
  (await q(`SELECT "salesCount" FROM product WHERE id = $1`, [productId]))[0]
    .salesCount;

/** Expects the order to be refused with this status/message and to change nothing. */
async function expectRefusedWithNoSideEffects(
  carts: number[],
  status: number,
  message: RegExp,
  watch: { pscIds: number[]; productIds: number[] },
) {
  const before = {
    orders: await orderCount(),
    stock: await Promise.all(watch.pscIds.map(stockOf)),
    sales: await Promise.all(watch.productIds.map(salesCount)),
  };
  let err: any;
  try {
    await placeOrder(carts);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(HttpException);
  expect(err.getStatus()).toBe(status);
  expect(err.message).toMatch(message);

  expect(await orderCount()).toBe(before.orders);
  expect(await Promise.all(watch.pscIds.map(stockOf))).toEqual(before.stock);
  expect(await Promise.all(watch.productIds.map(salesCount))).toEqual(
    before.sales,
  );
  expect(await bought(carts)).toEqual(carts.map(() => [false, null]));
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
  [{ id: women }] = await q(
    `INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Women', $1) RETURNING id`,
    [sub.id],
  );
  // "S" first on purpose: the old code fell back to the first size row.
  for (const s of ['S', 'M', 'L']) {
    [{ id: size[s] }] = await q(
      `INSERT INTO size (name) VALUES ($1) RETURNING id`,
      [s],
    );
  }
  [{ id: colorId }] = await q(
    `INSERT INTO colors (name, "colorCode") VALUES ('Black', '#000') RETURNING id`,
  );
  await q(
    `INSERT INTO "delivery-status" (id, name) VALUES (1, 'Pending'), (2, 'Processing'), (7, 'Cancelled'), (8, 'Product Returned')`,
  );
  await q(
    `INSERT INTO "payment-method" (id, name) VALUES (1, 'Cash on delivery'), (8, 'Pay at pickup')`,
  );
});

afterAll(async () => {
  await app?.close();
});

/* ---------------- the scenarios you asked for ---------------- */

describe('scenarios', () => {
  it('two lines of the same size are checked together: 2 + 2 with 2 in stock is refused', async () => {
    // Added while 4 were left (adding past the stock is refused), then 2
    // sold elsewhere: the cart now holds more than is left.
    const p = await product([[women, 'S', 4]]);
    const who = newShopper();
    const a = await cartLine(p.slug, women, 'S', 2, who);
    const b = await cartLine(p.slug, women, 'S', 2, who);
    await admin.updateProductStock(p.id, { [p.stock['women:S']]: -2 });
    expect(await stockOf(p.stock['women:S'])).toBe(2);
    await expectRefusedWithNoSideEffects(
      [a, b],
      409,
      /only 2 .*left in stock, and your order has 4/,
      {
        pscIds: [p.stock['women:S']],
        productIds: [p.id],
      },
    );
  });

  it('two lines of the same size that fit together (1 + 1 with 2 in stock) go through', async () => {
    const p = await product([[women, 'S', 2]]);
    const who = newShopper();
    const a = await cartLine(p.slug, women, 'S', 1, who);
    const b = await cartLine(p.slug, women, 'S', 1, who);
    const order = await placeOrder([a, b]);
    expect(await stockOf(p.stock['women:S'])).toBe(0);
    expect(await bought([a, b])).toEqual([
      [true, order.id],
      [true, order.id],
    ]);
    expect(await salesCount(p.id)).toBe(2);
  });

  it('item that sells out after it was added to the cart is refused', async () => {
    const p = await product([[men, 'M', 1]]);
    const cart = await cartLine(p.slug, men, 'M', 1, newShopper());
    // someone else buys the last one
    await placeOrder([await cartLine(p.slug, men, 'M', 1, newShopper())]);
    expect(await stockOf(p.stock['men:M'])).toBe(0);
    await expectRefusedWithNoSideEffects([cart], 409, /just sold out/, {
      pscIds: [p.stock['men:M']],
      productIds: [p.id],
    });
  });

  it('item set to 0 by the admin after it was added to the cart is refused', async () => {
    const p = await product([[men, 'L', 3]]);
    const cart = await cartLine(p.slug, men, 'L', 1, newShopper());
    await admin.updateProductStock(p.id, { [p.stock['men:L']]: -3 });
    await expectRefusedWithNoSideEffects([cart], 409, /just sold out/, {
      pscIds: [p.stock['men:L']],
      productIds: [p.id],
    });
  });

  it('two orders at the same moment for the last unit: exactly one succeeds', async () => {
    for (let round = 0; round < 5; round++) {
      const p = await product([[men, 'S', 1]]);
      const a = await cartLine(p.slug, men, 'S', 1, newShopper());
      const b = await cartLine(p.slug, men, 'S', 1, newShopper());
      const before = await orderCount();

      const results = await Promise.allSettled([
        placeOrder([a]),
        placeOrder([b]),
      ]);

      const ok = results.filter((r) => r.status === 'fulfilled');
      const refused = results.filter(
        (r) => r.status === 'rejected',
      ) as PromiseRejectedResult[];
      expect(ok).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0].reason.getStatus()).toBe(409);
      expect(refused[0].reason.message).toMatch(/just sold out/);
      expect(await stockOf(p.stock['men:S'])).toBe(0);
      expect(await orderCount()).toBe(before + 1);
      // the loser's cart line is untouched, still in their cart
      const states = await bought([a, b]);
      expect(states.filter(([isBought]) => isBought)).toHaveLength(1);
      expect(await salesCount(p.id)).toBe(1);
    }
  });

  it('multi-line order where only the SECOND line fails changes nothing at all', async () => {
    // Different sizes: since phase 2 one size's stock is shared by every
    // product type, so "Men S" and "Women S" would be the same stock.
    const p = await product([
      [men, 'S', 5],
      [women, 'M', 3],
    ]);
    const who = newShopper();
    const ok = await cartLine(p.slug, men, 'S', 1, who);
    const tooMany = await cartLine(p.slug, women, 'M', 3, who);
    // one M sold elsewhere after it was added
    await admin.updateProductStock(p.id, { [p.stock['women:M']]: -1 });
    expect(await stockOf(p.stock['women:M'])).toBe(2);
    await expectRefusedWithNoSideEffects(
      [ok, tooMany],
      409,
      /only 2 .*\(size M\)/,
      {
        pscIds: [p.stock['men:S'], p.stock['women:M']],
        productIds: [p.id],
      },
    );
    // and the same order without the bad line still works afterwards
    await placeOrder([ok]);
    expect(await stockOf(p.stock['men:S'])).toBe(4);
  });

  it('multi-line order across two products where the second product fails changes nothing', async () => {
    const p1 = await product([[men, 'S', 5]]);
    const p2 = await product([[men, 'S', 1]]);
    const who = newShopper();
    const a = await cartLine(p1.slug, men, 'S', 2, who);
    const b = await cartLine(p2.slug, men, 'S', 1, who);
    // someone else buys the last one while it sits in this cart
    await placeOrder([await cartLine(p2.slug, men, 'S', 1, newShopper())]);
    expect(await stockOf(p2.stock['men:S'])).toBe(0);
    await expectRefusedWithNoSideEffects([a, b], 409, /just sold out/, {
      pscIds: [p1.stock['men:S'], p2.stock['men:S']],
      productIds: [p1.id, p2.id],
    });
  });
});

/* ---------------- edge cases ---------------- */

describe('edge cases', () => {
  it('ordering exactly what is left works and leaves 0; the next order is refused', async () => {
    const p = await product([[men, 'M', 3]]);
    // in another cart before the stock ran out
    const next = await cartLine(p.slug, men, 'M', 1, newShopper());
    await placeOrder([await cartLine(p.slug, men, 'M', 3, newShopper())]);
    expect(await stockOf(p.stock['men:M'])).toBe(0);
    // a sold-out size can't be added any more ...
    await expect(cartLine(p.slug, men, 'M', 1, newShopper())).rejects.toThrow(
      /sold out in that colour/,
    );
    // ... and the line added earlier is refused at checkout
    await expectRefusedWithNoSideEffects([next], 409, /just sold out/, {
      pscIds: [p.stock['men:M']],
      productIds: [p.id],
    });
  });

  it("Women's L when the Women line has no L: refused (used to go through with no stock taken)", async () => {
    const p = await product([
      [men, 'L', 5],
      [women, 'S', 2],
    ]);
    // Stock is shared, but Women doesn't list L: refused at add-to-cart.
    await expect(cartLine(p.slug, women, 'L', 1, newShopper())).rejects.toThrow(
      /no longer available/,
    );
    expect(
      await q(`SELECT count(*)::int n FROM cart WHERE "productId" = $1`, [p.id]),
    ).toEqual([{ n: 0 }]);
    expect(await stockOf(p.stock['men:L'])).toBe(5);
  });

  it("an open cart line whose type stopped listing the size is refused at checkout", async () => {
    const p = await product([
      [men, 'L', 5],
      [women, 'L', 5],
    ]);
    const cart = await cartLine(p.slug, women, 'L', 1, newShopper());
    await q(`DELETE FROM product_size_category WHERE id = $1`, [
      p.stock['women:L'],
    ]);
    await expectRefusedWithNoSideEffects([cart], 409, /no longer available/, {
      pscIds: [p.stock['men:L']],
      productIds: [p.id],
    });
  });

  it('a product without sizes sells from its size-less row, not from size "S"', async () => {
    // Size "S" row exists in the same category - the old code would have
    // matched it, because TypeORM drops `name: null` from the lookup.
    const p = await product([
      [men, null, 3],
      [men, 'S', 9],
    ]);
    await placeOrder([await cartLine(p.slug, men, undefined, 2, newShopper())]);
    expect(await stockOf(p.stock['men:-'])).toBe(1);
    expect(await stockOf(p.stock['men:S'])).toBe(9);
  });

  it('a cart line without a category still finds its stock row (kept lenient)', async () => {
    const p = await product([[men, 'S', 4]]);
    await placeOrder([await cartLine(p.slug, undefined, 'S', 1, newShopper())]);
    expect(await stockOf(p.stock['men:S'])).toBe(3);
  });

  it('add-to-cart refuses a quantity of 0, below 0 or not whole, and saves no cart', async () => {
    const p = await product([[men, 'S', 4]]);
    const who = newShopper();
    const carts = async () =>
      Number(
        (
          await q(
            `SELECT count(*) n FROM cart c JOIN users u ON u.id = c."customerId" WHERE u.email = $1`,
            [who],
          )
        )[0].n,
      );
    for (const bad of [0, -5, 1.5, 'abc', null, 11]) {
      let err: any;
      try {
        await cartLine(p.slug, men, 'S', bad as any, who);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(400);
      expect(err.message).toMatch(bad === 11 ? /up to 10/ : /at least 1/);
    }
    expect(await carts()).toBe(0);
  });

  it('add-to-cart ignores fields a shopper must not set (id, isBought, history, stock bookkeeping)', async () => {
    const p = await product([[men, 'S', 5]]);
    const victim = await cartLine(p.slug, men, 'S', 1, newShopper());
    const order = await placeOrder([
      await cartLine(p.slug, men, 'S', 1, newShopper()),
    ]);
    const c: any = await admin.createNewCart({
      id: victim,
      isBought: true,
      history: { id: order.id },
      stockTakenQuantity: 99,
      restockedQuantity: -50,
      totalPrice: 1,
      productId: p.slug,
      category: men,
      size: 'S',
      Quantity: 1,
      colorId,
      customerEmail: newShopper(),
    });
    expect(c.id).not.toBe(victim);
    const [row] = await q(
      `SELECT "isBought", "historyId", "stockTakenQuantity", "restockedQuantity", "totalPrice" FROM cart WHERE id = $1`,
      [c.id],
    );
    expect(row).toEqual({
      isBought: false,
      historyId: null,
      stockTakenQuantity: null,
      restockedQuantity: 0,
      totalPrice: 0,
    });
    expect(await bought([victim])).toEqual([[false, null]]);
  });

  it('an old cart line with more than 10 is refused at checkout and changes nothing', async () => {
    const p = await product([[men, 'S', 50]]);
    const cart = await cartLine(p.slug, men, 'S', 1, newShopper());
    await q(`UPDATE cart SET "Quantity" = 20 WHERE id = $1`, [cart]);
    await expectRefusedWithNoSideEffects([cart], 400, /up to 10 of/, {
      pscIds: [p.stock['men:S']],
      productIds: [p.id],
    });
  });

  // Carts saved before add-to-cart checked the quantity can still hold these.
  for (const [what, legacyQty] of [
    ['a negative quantity', -5],
    ['a quantity of 0 (a ৳0 line)', 0],
  ] as const) {
    it(`an old cart line with ${what} is refused at checkout and changes nothing`, async () => {
      const p = await product([[men, 'S', 4]]);
      const cart = await cartLine(p.slug, men, 'S', 1, newShopper());
      await q(`UPDATE cart SET "Quantity" = $1 WHERE id = $2`, [
        legacyQty,
        cart,
      ]);
      await expectRefusedWithNoSideEffects(
        [cart],
        400,
        /quantity .* is not valid/,
        {
          pscIds: [p.stock['men:S']],
          productIds: [p.id],
        },
      );
    });
  }

  it('the same cart id sent twice is ordered once, not twice and not refused', async () => {
    const p = await product([[men, 'S', 5]]);
    const cart = await cartLine(p.slug, men, 'S', 2, newShopper());
    const order = await placeOrder([cart, cart]);
    expect(await bought([cart])).toEqual([[true, order.id]]);
    expect(await stockOf(p.stock['men:S'])).toBe(3);
    expect(await salesCount(p.id)).toBe(1);
  });

  it('two orders for the same two products in DIFFERENT sizes (no shared stock row) do not deadlock on the sales count', async () => {
    // No stock row is shared, so only the product rows (salesCount) are
    // contended. The window is too small to hit by chance, so the test forces
    // the worst interleaving: after an order's FIRST product update it waits
    // (up to 1.5s) until the other order has made its first one too.
    //   - products updated in cart order (old): A holds p1, B holds p2, each
    //     then waits for the other -> Postgres kills one with "deadlock detected"
    //   - lowest product id first (now): B blocks on p1 behind A, A's wait
    //     times out, A commits, then B finishes. Both orders go through.
    const p1 = await product([
      [men, 'S', 5],
      [men, 'M', 5],
    ]);
    const p2 = await product([
      [men, 'S', 5],
      [men, 'M', 5],
    ]);
    const whoA = newShopper();
    const a1 = await cartLine(p1.slug, men, 'S', 1, whoA);
    const a2 = await cartLine(p2.slug, men, 'S', 1, whoA);
    const whoB = newShopper();
    // p2 first, so B's cart ids are in the opposite product order too
    const b2 = await cartLine(p2.slug, men, 'M', 1, whoB);
    const b1 = await cartLine(p1.slug, men, 'M', 1, whoB);

    const { Repository } = await import('typeorm');
    const original = Repository.prototype.increment;
    const seen = new Set<unknown>();
    let arrived = 0;
    let release: () => void;
    const bothArrived = new Promise<void>((r) => (release = r));
    const spy = jest
      .spyOn(Repository.prototype, 'increment')
      .mockImplementation(async function (this: any, ...args: any[]) {
        const res = await original.apply(this, args);
        if (args[1] === 'salesCount' && !seen.has(this.manager)) {
          seen.add(this.manager);
          if (++arrived === 2) release();
          await Promise.race([
            bothArrived,
            new Promise((r) => setTimeout(r, 1500)),
          ]);
        }
        return res;
      });
    let results: PromiseSettledResult<any>[];
    try {
      results = await Promise.allSettled([
        placeOrder([a1, a2]),
        placeOrder([b2, b1]),
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(
      results
        .filter((r) => r.status === 'rejected')
        .map((r: PromiseRejectedResult) => String(r.reason?.message)),
    ).toEqual([]);
    expect(await salesCount(p1.id)).toBe(2);
    expect(await salesCount(p2.id)).toBe(2);
    expect(await stockOf(p1.stock['men:S'])).toBe(4);
    expect(await stockOf(p2.stock['men:M'])).toBe(4);
  });

  it('a product with no stock rows at all is refused (already at add-to-cart)', async () => {
    const p = await product([]);
    await expect(cartLine(p.slug, men, 'S', 1, newShopper())).rejects.toThrow(
      /no longer available/,
    );
    expect(
      await q(`SELECT count(*)::int n FROM cart WHERE "productId" = $1`, [p.id]),
    ).toEqual([{ n: 0 }]);
  });

  it('opposite-order concurrent orders on two shared rows do not deadlock', async () => {
    const p = await product([
      [men, 'S', 10],
      [men, 'M', 10],
    ]);
    const jobs = [];
    for (let i = 0; i < 6; i++) {
      const who = newShopper();
      const s = await cartLine(p.slug, men, 'S', 1, who);
      const m = await cartLine(p.slug, men, 'M', 1, who);
      jobs.push(placeOrder(i % 2 ? [s, m] : [m, s]));
    }
    const results = await Promise.allSettled(jobs);
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(await stockOf(p.stock['men:S'])).toBe(4);
    expect(await stockOf(p.stock['men:M'])).toBe(4);
  });

  it('a cart that is already in an order cannot be ordered again', async () => {
    const p = await product([[men, 'S', 5]]);
    const cart = await cartLine(p.slug, men, 'S', 1, newShopper());
    await placeOrder([cart]);
    const orders = await orderCount();
    await expect(placeOrder([cart])).rejects.toThrow(/already ordered/);
    expect(await orderCount()).toBe(orders);
    expect(await stockOf(p.stock['men:S'])).toBe(4);
  });
});

/* ---------------- cart quantity check (cart page +/-) ---------------- */

describe('cart quantity check', () => {
  const uniqueIdOf = async (cartId: number) =>
    (await q(`SELECT "uniqueId" FROM cart WHERE id = $1`, [cartId]))[0]
      .uniqueId;

  it('allows up to the stock, refuses more, refuses a sold-out size', async () => {
    const p = await product([[men, 'S', 3]]);
    const who = newShopper();
    const uid = await uniqueIdOf(await cartLine(p.slug, men, 'S', 1, who));
    await expect(admin.updateCartQuantity(uid, who, 3)).resolves.toMatchObject({
      Quantity: 3,
    });
    await expect(admin.updateCartQuantity(uid, who, 4)).rejects.toThrow(
      /only 3 left/,
    );

    await admin.updateProductStock(p.id, { [p.stock['men:S']]: -3 });
    await expect(admin.updateCartQuantity(uid, who, 1)).rejects.toThrow(
      /sold out/,
    );
  });

  it("refuses a size the category doesn't have", async () => {
    const p = await product([
      [men, 'S', 3],
      [women, 'S', 3],
    ]);
    const who = newShopper();
    // refused already when added
    await expect(cartLine(p.slug, women, 'M', 1, who)).rejects.toThrow(
      /no longer available/,
    );
    // a line added while Women still listed S, then S was dropped there
    const uid = await uniqueIdOf(await cartLine(p.slug, women, 'S', 1, who));
    await q(`DELETE FROM product_size_category WHERE id = $1`, [
      p.stock['women:S'],
    ]);
    await expect(admin.updateCartQuantity(uid, who, 2)).rejects.toThrow(
      /no longer available/,
    );
  });

  it('adding to the cart counts what the cart already holds of that size (audit #1)', async () => {
    const p = await product([[men, 'S', 10], [men, 'M', 10]]);
    const who = newShopper();
    const lines = async () =>
      Number(
        (
          await q(
            `SELECT COALESCE(SUM(c."Quantity"),0) n FROM cart c JOIN users u ON u.id = c."customerId"
              WHERE u.email = $1 AND c."isBought" = false`,
            [who],
          )
        )[0].n,
      );
    await cartLine(p.slug, men, 'S', 10, who);
    // the same size again: refused, the cart keeps 10
    await expect(cartLine(p.slug, men, 'S', 10, who)).rejects.toThrow(
      /already has all 10/,
    );
    await expect(cartLine(p.slug, men, 'S', 1, who)).rejects.toThrow(
      /already has all 10/,
    );
    expect(await lines()).toBe(10);
    // another size is its own stock
    await cartLine(p.slug, men, 'M', 6, who);
    await expect(cartLine(p.slug, men, 'M', 5, who)).rejects.toThrow(
      /only 10 left in this size, and your cart already has 6\. You can add 4 more/,
    );
    await cartLine(p.slug, men, 'M', 4, who);
    expect(await lines()).toBe(20);
    // more than the stock in one go
    await expect(cartLine(p.slug, men, 'S', 11, newShopper())).rejects.toThrow();
    const p2 = await product([[men, 'S', 3]]);
    await expect(cartLine(p2.slug, men, 'S', 4, newShopper())).rejects.toThrow(
      /only 3 left in this size\.$/,
    );
    // another shopper's cart doesn't count
    await cartLine(p.slug, men, 'S', 10, newShopper());
  });

  it('buy now only counts its own line; ordered lines never count', async () => {
    const p = await product([[men, 'S', 5]]);
    const who = newShopper();
    await cartLine(p.slug, men, 'S', 5, who);
    const c: any = await admin.createNewCart({
      productId: p.slug,
      category: men,
      size: 'S',
      Quantity: 2,
      colorId,
      customerEmail: who,
      buyNow: true,
    });
    await placeOrder([c.id]);
    expect(await stockOf(p.stock['men:S'])).toBe(3);
    // the 5 still in the cart are now more than is left: checkout says so
    // (and adding more is refused); bought lines are not counted
    await expect(cartLine(p.slug, men, 'S', 1, who)).rejects.toThrow(
      /already has all 3/,
    );
  });

  it('raising a cart line counts the other lines of the same size', async () => {
    const p = await product([[men, 'S', 10]]);
    const who = newShopper();
    const a = await uniqueIdOf(await cartLine(p.slug, men, 'S', 5, who));
    await cartLine(p.slug, men, 'S', 5, who);
    await expect(admin.updateCartQuantity(a, who, 6)).rejects.toThrow(
      /your cart already has 5\. You can add 5 more/,
    );
    await expect(admin.updateCartQuantity(a, who, 5)).resolves.toMatchObject({
      Quantity: 5,
    });
    await expect(admin.updateCartQuantity(a, who, 3)).resolves.toMatchObject({
      Quantity: 3,
    });
  });

  it('refuses more than 10', async () => {
    const p = await product([[men, 'S', 30]]);
    const who = newShopper();
    const uid = await uniqueIdOf(await cartLine(p.slug, men, 'S', 1, who));
    await expect(admin.updateCartQuantity(uid, who, 11)).rejects.toThrow(
      /between 1 and 10/,
    );
    await expect(admin.updateCartQuantity(uid, who, 10)).resolves.toMatchObject(
      { Quantity: 10 },
    );
  });
});

/* ---------------- "In stock" label ---------------- */

const ifStockOf = async (productId: number) =>
  (await q(`SELECT "ifStock" FROM product WHERE id = $1`, [productId]))[0]
    .ifStock;

describe('"In stock" label', () => {
  it('turns off when an order takes the last unit of every size', async () => {
    const p = await product([
      [men, 'S', 1],
      [men, 'M', 0],
    ]);
    expect(await ifStockOf(p.id)).toBe(true);
    await placeOrder([await cartLine(p.slug, men, 'S', 1, newShopper())]);
    expect(await ifStockOf(p.id)).toBe(false);
  });

  it('stays on while any size has stock left', async () => {
    const p = await product([
      [men, 'S', 1],
      [men, 'M', 2],
    ]);
    await placeOrder([await cartLine(p.slug, men, 'S', 1, newShopper())]);
    expect(await ifStockOf(p.id)).toBe(true);
  });

  it('inventory +/-: off at 0, back on when a sold-out product gets stock', async () => {
    const p = await product([[men, 'S', 2]]);
    await admin.updateProductStock(p.id, { [p.stock['men:S']]: -2 });
    expect(await ifStockOf(p.id)).toBe(false);
    await admin.updateProductStock(p.id, { [p.stock['men:S']]: 3 });
    expect(await ifStockOf(p.id)).toBe(true);
    expect(await stockOf(p.stock['men:S'])).toBe(3);
  });

  it('inventory +/-: a product the admin marked out of stock (with stock) stays that way', async () => {
    const p = await product([[men, 'S', 2]]);
    await q(`UPDATE product SET "ifStock" = false WHERE id = $1`, [p.id]);
    await admin.updateProductStock(p.id, { [p.stock['men:S']]: 1 });
    expect(await ifStockOf(p.id)).toBe(false);
  });

  it('inventory +/-: never below 0', async () => {
    const p = await product([[men, 'S', 2]]);
    await admin.updateProductStock(p.id, { [p.stock['men:S']]: -9 });
    expect(await stockOf(p.stock['men:S'])).toBe(0);
  });
});

/* ---------------- putting stock back ---------------- */

describe('putting stock back', () => {
  const setStatus = (token: string, updates: any) =>
    admin.updateBuyingHistoryStatusByToken(token, updates);
  const cancel = (token: string) =>
    setStatus(token, {
      dateKey: 'cancelDate',
      statusName: 'Cancelled',
      cancelDate: new Date().toISOString(),
    });
  const markReturned = (token: string) =>
    setStatus(token, {
      dateKey: 'returnDate',
      statusName: 'Returned',
      returnDate: new Date().toISOString(),
    });
  const restocked = async (cartId: number) =>
    (await q(`SELECT "restockedQuantity" FROM cart WHERE id = $1`, [cartId]))[0]
      .restockedQuantity;

  /** An order of `qty` from a product with `stock`; returns everything. */
  async function orderOf(stock: number, qty: number) {
    const p = await product([[men, 'S', stock]]);
    const who = newShopper();
    const cart = await cartLine(p.slug, men, 'S', qty, who);
    const order: any = await placeOrder([cart]);
    return { p, who, cart, order, psc: p.stock['men:S'] };
  }

  it('cancelling puts every unit back, and turns "In stock" back on', async () => {
    const { p, cart, order, psc } = await orderOf(2, 2);
    expect(await stockOf(psc)).toBe(0);
    expect(await ifStockOf(p.id)).toBe(false);
    await cancel(order.trackingToken);
    expect(await stockOf(psc)).toBe(2);
    expect(await restocked(cart)).toBe(2);
    expect(await ifStockOf(p.id)).toBe(true);
  });

  it('marking returned puts every unit back', async () => {
    const { order, psc } = await orderOf(5, 3);
    await setStatus(order.trackingToken, {
      dateKey: 'processingDate',
      statusName: 'Processing',
    });
    expect(await stockOf(psc)).toBe(2);
    await markReturned(order.trackingToken);
    expect(await stockOf(psc)).toBe(5);
  });

  it('a multi-line order puts each line back on its own row', async () => {
    const p = await product([
      [men, 'S', 4],
      [women, 'M', 4],
    ]);
    const who = newShopper();
    const a = await cartLine(p.slug, men, 'S', 1, who);
    const b = await cartLine(p.slug, women, 'M', 3, who);
    const order: any = await placeOrder([a, b]);
    await cancel(order.trackingToken);
    expect(await stockOf(p.stock['men:S'])).toBe(4);
    expect(await stockOf(p.stock['women:M'])).toBe(4);
  });

  it('once cancelled, the status cannot change again - and nothing is put back twice', async () => {
    const { order, psc } = await orderOf(3, 1);
    await cancel(order.trackingToken);
    expect(await stockOf(psc)).toBe(3);
    await expect(cancel(order.trackingToken)).rejects.toThrow(
      /already cancelled or returned/,
    );
    await expect(markReturned(order.trackingToken)).rejects.toThrow(
      /already cancelled or returned/,
    );
    await expect(
      setStatus(order.trackingToken, { statusName: 'Processing' }),
    ).rejects.toThrow(/already cancelled or returned/);
    expect(await stockOf(psc)).toBe(3);
  });

  it('two cancels at the same moment put the stock back once', async () => {
    const { order, psc } = await orderOf(4, 2);
    const results = await Promise.allSettled([
      cancel(order.trackingToken),
      cancel(order.trackingToken),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await stockOf(psc)).toBe(4);
  });

  it('deleting an order puts its stock back; deleting a cancelled one does not do it twice', async () => {
    const first = await orderOf(3, 2);
    await admin.deleteHistory(first.order.trackingToken);
    expect(await stockOf(first.psc)).toBe(3);

    const second = await orderOf(3, 2);
    await cancel(second.order.trackingToken);
    await admin.deleteHistory(second.order.trackingToken);
    expect(await stockOf(second.psc)).toBe(3);
  });

  it('a status change that is not cancel/return leaves stock alone', async () => {
    const { order, psc } = await orderOf(3, 1);
    await setStatus(order.trackingToken, {
      dateKey: 'processingDate',
      statusName: 'Processing',
    });
    expect(await stockOf(psc)).toBe(2);
  });

  it('a line ordered before stock was recorded per line is NOT put back', async () => {
    const { cart, order, psc } = await orderOf(3, 1);
    await q(`UPDATE cart SET "stockTakenQuantity" = NULL WHERE id = $1`, [
      cart,
    ]);
    await cancel(order.trackingToken);
    expect(await stockOf(psc)).toBe(2);
  });

  // Shared stock of one size of a product (phase 2: the variant).
  const sizeStock = async (productId: number, sizeName: string) =>
    (
      await q(
        `SELECT v.stock FROM product_variant v JOIN size s ON s.id = v."sizeId"
          WHERE v."productId" = $1 AND s.name = $2 AND NOT v.retired`,
        [productId, sizeName],
      )
    )[0]?.stock;
  // The real admin edit form: it recreates every stock row.
  const editStock = (productId: number, spec: any[]) =>
    admin.updateProduct(
      productId,
      { catsInfo: JSON.stringify(spec), ifStock: 'true' },
      undefined,
    );

  it('after the product was edited (stock rows recreated), stock goes back to the same size', async () => {
    const { p, order } = await orderOf(3, 2);
    await editStock(p.id, [men, [size.S, 5]]);
    expect(await sizeStock(p.id, 'S')).toBe(5);
    await cancel(order.trackingToken);
    expect(await sizeStock(p.id, 'S')).toBe(7);
    // and the recreated row shows the same shared number
    const [row] = await q(
      `SELECT quantity FROM product_size_category WHERE "productId" = $1 AND "sizeId" = $2`,
      [p.id, size.S],
    );
    expect(row.quantity).toBe(7);
  });

  it('if that size no longer exists, the cancel still works and nothing is put back', async () => {
    const { p, cart, order } = await orderOf(3, 2);
    // The admin removes size S (only M is sold now): S is retired.
    await editStock(p.id, [men, [size.M, 4]]);
    await expect(cancel(order.trackingToken)).resolves.toBeTruthy();
    expect(await restocked(cart)).toBe(0);
    expect(await sizeStock(p.id, 'S')).toBeUndefined();
    expect(await sizeStock(p.id, 'M')).toBe(4);
  });

  it('a product the admin marked out of stock (with stock left) stays that way after a cancel', async () => {
    const { p, order } = await orderOf(5, 1);
    await q(`UPDATE product SET "ifStock" = false WHERE id = $1`, [p.id]);
    await cancel(order.trackingToken);
    expect(await ifStockOf(p.id)).toBe(false);
  });

  describe('cancel/return requests', () => {
    const request = (o: any, who: string, cartId: number, quantity: any) =>
      admin.confirmReturnOrCancellation(
        [{ cartId, quantity }],
        'Too big',
        o.trackingToken,
        who,
      );
    const qtyOf = async (cartId: number) =>
      (await q(`SELECT "Quantity" FROM cart WHERE id = $1`, [cartId]))[0]
        .Quantity;

    it('approving takes the requested units off the line and puts exactly those back', async () => {
      const { who, cart, order, psc } = await orderOf(5, 3);
      expect(await stockOf(psc)).toBe(2);
      const { createdReturns } = await request(order, who, cart, 2);
      await admin.updateApproveReq(createdReturns[0].id);
      expect(await qtyOf(cart)).toBe(1);
      expect(await stockOf(psc)).toBe(4);

      // approving again is refused and changes nothing
      await expect(
        admin.updateApproveReq(createdReturns[0].id),
      ).rejects.toThrow(/already approved/);
      expect(await qtyOf(cart)).toBe(1);
      expect(await stockOf(psc)).toBe(4);

      // cancelling the rest of the order puts back only what is still out
      await cancel(order.trackingToken);
      expect(await stockOf(psc)).toBe(5);
    });

    it('rejecting changes nothing on the order or in stock, and ends the request', async () => {
      const { who, cart, order, psc } = await orderOf(5, 3);
      const before = await q(
        `SELECT "Quantity", "totalPrice" FROM cart WHERE id = $1`,
        [cart],
      );
      const { createdReturns } = await request(order, who, cart, 2);
      const id = createdReturns[0].id;
      const pendingBefore = (await admin.getAdminBadgeCounts()).pendingRequests;

      const { data, audit } = await admin.rejectRequest(id, '  Worn, tag removed  ');
      expect(data.rejectedAt).toBeTruthy();
      expect(data.rejectNote).toBe('Worn, tag removed');
      expect(data.isApproved).toBe(false);
      expect(audit).toMatchObject({ action: 'returns.reject', entityId: id });
      expect(
        await q(`SELECT "Quantity", "totalPrice" FROM cart WHERE id = $1`, [cart]),
      ).toEqual(before);
      expect(await stockOf(psc)).toBe(2);
      expect((await admin.getAdminBadgeCounts()).pendingRequests).toBe(
        pendingBefore - 1,
      );

      // rejected: can't be rejected again or approved later
      await expect(admin.rejectRequest(id, null)).rejects.toThrow(/already rejected/);
      await expect(admin.updateApproveReq(id)).rejects.toThrow(/was rejected/);
      expect(await qtyOf(cart)).toBe(3);
      expect(await stockOf(psc)).toBe(2);

      // the customer can still ask again, and that request can be approved
      const again = (await request(order, who, cart, 1)).createdReturns[0];
      await admin.updateApproveReq(again.id);
      expect(await qtyOf(cart)).toBe(2);
      expect(await stockOf(psc)).toBe(3);
    });

    it('an approved request cannot be rejected; bad ids and notes are refused', async () => {
      const { who, cart, order, psc } = await orderOf(5, 3);
      const r = (await request(order, who, cart, 1)).createdReturns[0];
      await admin.updateApproveReq(r.id);
      await expect(admin.rejectRequest(r.id, '')).rejects.toThrow(/already approved/);
      const [row] = await q(`SELECT "rejectedAt" FROM "returnORcancel" WHERE id = $1`, [r.id]);
      expect(row.rejectedAt).toBeNull();
      expect(await stockOf(psc)).toBe(3);

      const r2 = (await request(order, who, cart, 1)).createdReturns[0];
      for (const bad of [0, -1, 'x', 1.5, 99999999]) {
        await expect(admin.rejectRequest(bad, '')).rejects.toThrow(/not found/);
      }
      await expect(admin.rejectRequest(r2.id, 'x'.repeat(501))).rejects.toThrow(/500/);
      await expect(admin.rejectRequest(r2.id, { a: 1 })).rejects.toThrow(/text/);
      const [row2] = await q(`SELECT "rejectedAt" FROM "returnORcancel" WHERE id = $1`, [r2.id]);
      expect(row2.rejectedAt).toBeNull();
    });

    it('approve and reject of the same request at the same moment: exactly one wins', async () => {
      const { who, cart, order, psc } = await orderOf(5, 3);
      const r = (await request(order, who, cart, 1)).createdReturns[0];
      const [a, b] = await Promise.allSettled([
        admin.updateApproveReq(r.id),
        admin.rejectRequest(r.id, ''),
      ]);
      expect([a, b].filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      const [row] = await q(
        `SELECT "isApproved", "rejectedAt" FROM "returnORcancel" WHERE id = $1`,
        [r.id],
      );
      if (a.status === 'fulfilled') {
        expect(row.isApproved).toBe(true);
        expect(row.rejectedAt).toBeNull();
        expect(await stockOf(psc)).toBe(3);
      } else {
        expect(row.isApproved).toBe(false);
        expect(row.rejectedAt).toBeTruthy();
        expect(await stockOf(psc)).toBe(2);
      }
    });

    it('two approvals of the same request at the same moment: one wins', async () => {
      const { who, cart, order, psc } = await orderOf(5, 3);
      const { createdReturns } = await request(order, who, cart, 1);
      const results = await Promise.allSettled([
        admin.updateApproveReq(createdReturns[0].id),
        admin.updateApproveReq(createdReturns[0].id),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await qtyOf(cart)).toBe(2);
      expect(await stockOf(psc)).toBe(3);
    });

    it('two requests that together ask for more than the line has: the second only gets what is left', async () => {
      const { who, cart, order, psc } = await orderOf(5, 3);
      const r1 = (await request(order, who, cart, 2)).createdReturns[0];
      const r2 = (await request(order, who, cart, 2)).createdReturns[0];
      await admin.updateApproveReq(r1.id);
      await admin.updateApproveReq(r2.id);
      expect(await qtyOf(cart)).toBe(0);
      expect(await stockOf(psc)).toBe(5);
    });

    it('approving on an already-cancelled order is refused and does not put stock back twice', async () => {
      const { who, cart, order, psc } = await orderOf(5, 3);
      const r = (await request(order, who, cart, 2)).createdReturns[0];
      await cancel(order.trackingToken);
      expect(await stockOf(psc)).toBe(5);
      await expect(admin.updateApproveReq(r.id)).rejects.toThrow(
        /already cancelled or returned/,
      );
      expect(await stockOf(psc)).toBe(5);
    });

    it('a request for 0, a fraction, or more than the line has is refused and saves nothing', async () => {
      const { who, cart, order } = await orderOf(5, 2);
      const count = async () =>
        Number(
          (
            await q(
              `SELECT count(*) n FROM "returnORcancel" WHERE "cartId" = $1`,
              [cart],
            )
          )[0].n,
        );
      for (const bad of [0, -1, 1.5, 3, 'x']) {
        await expect(request(order, who, cart, bad)).rejects.toThrow(
          /between 1 and 2/,
        );
      }
      expect(await count()).toBe(0);
    });
  });
});
