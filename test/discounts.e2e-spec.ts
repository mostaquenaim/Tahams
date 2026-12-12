/* Discounts end to end (docs/DISCOUNTS.md).
 *
 * Boots the real app against a THROWAWAY Postgres database and checks:
 *   - a product type's discount lives on the type, with a Bangladesh-time
 *     window; setting it never writes the products' own discounts, and every
 *     product in the type carries the copy (typeDiscounts) at once;
 *   - checkout charges the HIGHEST live discount of the product's own and its
 *     types', never two added, and records which one;
 *   - scheduled, ended and removed discounts don't count;
 *   - the checkout guard: a total the shopper didn't see is refused and
 *     changes nothing;
 *   - a product's own discount window through the product forms;
 *   - the "clear own discounts" tool, validation, permissions, audit;
 *   - variants:check stays ok (it compares the typeDiscounts copy too).
 *
 * Database: <DB_NAME from .env>_discount_e2e (or DISCOUNT_E2E_DB_NAME),
 * created if missing and WIPED at the start of every run. Refuses names not
 * ending in _e2e / _test and non-local hosts.
 *
 *   npm run test:discount
 */
import 'reflect-metadata';
import { join } from 'path';
import * as fs from 'fs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import * as bcrypt from 'bcrypt';
import * as dotenv from 'dotenv';
import { Client } from 'pg';
import * as request from 'supertest';
import * as sharp from 'sharp';
import { OWNER_ROLE_KEY } from 'src/Rbac/permissions';
import { checkVariants } from 'src/Variants/variant-check';
import type { AdminService as AdminServiceType } from 'src/Admin/Services/admin.service';

jest.setTimeout(5 * 60 * 1000);

const envFile = dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.DISCOUNT_E2E_DB_NAME || `${BASE_DB}_discount_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB)) {
  throw new Error(`Refusing to run: test database "${TEST_DB}" must end in _e2e or _test`);
}
if (TEST_DB === BASE_DB) throw new Error('Refusing to run: test database equals the app database');
if (!['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST))) {
  throw new Error(`Refusing to run against non-local DB host "${DB_HOST}"`);
}
// Before AppModule is imported (ConfigModule keeps an existing env value).
process.env.DB_NAME = TEST_DB;

const pgConfig = (database: string) => ({
  host: DB_HOST, port: DB_PORT, user: DB_USERNAME, password: DB_PASSWORD, database,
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
let token: string;
const q = (sql: string, params?: any[]) => ds.query(sql, params);

const type: Record<string, number> = {};
const size: Record<string, number> = {};

const UPLOADS = join(process.cwd(), 'uploads');
const createdFiles: string[] = [];
async function makeImage(): Promise<string> {
  if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });
  const name = `e2e-discount-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
  await sharp({ create: { width: 4, height: 4, channels: 3, background: '#888' } }).png().toFile(join(UPLOADS, name));
  createdFiles.push(join(UPLOADS, name));
  for (const dir of ['thumb', 'side-thumb']) createdFiles.push(join(UPLOADS, dir, name.replace(/\.png$/, '.webp')));
  return name;
}

const call = async (method: 'get' | 'put' | 'post', path: string, body?: any, auth = true) => {
  let r = request(app.getHttpServer())[method](`/api${path}`);
  if (auth) r = r.set('Authorization', `Bearer ${token}`);
  if (body !== undefined) r = r.send(body);
  const res = await r;
  return { status: res.status, body: res.body };
};

type Spec = [string, [string, number][]][];
const catsInfo = (spec: Spec) =>
  JSON.stringify(spec.flatMap(([t, sizes]) => [type[t], ...sizes.map(([s, n]) => [size[s], n])]));

let k = 0;
async function product(spec: Spec, extra: Record<string, any> = {}) {
  k += 1;
  const p: any = await admin.createNewProduct({
    name: `Disc Tee ${k}`,
    serialNo: `D-${k}`,
    description: 'e2e',
    color: 'Black',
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

const row = async (id: number) => (await q(`SELECT * FROM product WHERE id = $1`, [id]))[0];
const slugOf = async (id: number) => (await row(id)).productId;
const stockOf = async (id: number) =>
  Number((await q(`SELECT COALESCE(SUM(stock),0)::int n FROM product_variant WHERE "productId" = $1 AND NOT retired`, [id]))[0].n);

let shopper = 0;
async function cartLine(productId: number, t: string, s = 'M', qty = 1) {
  return (await admin.createNewCart({
    productId: await slugOf(productId),
    category: type[t],
    size: s,
    Quantity: qty,
    customerEmail: `e2e-discount-${++shopper}@test.local`,
  })) as any;
}
const order = (carts: number[], extra: Record<string, any> = {}) =>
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
    ...extra,
  }) as Promise<any>;
const lineOf = async (cartId: number) =>
  (await q(`SELECT "isBought", "unitPrice", "totalPrice", "discountPercent", "discountSource" FROM cart WHERE id = $1`, [cartId]))[0];

/** Move a type's window as if time had passed (the API refuses past ends). */
async function setTypeWindow(t: string, percent: number, startsAt: string | null, endsAt: string | null) {
  await q(
    `UPDATE "sub-sub-category" SET "discountPercentage" = $2, "discountStartsAt" = $3, "discountEndsAt" = $4 WHERE id = $1`,
    [type[t], percent, startsAt, endsAt],
  );
  const ids = (await q(`SELECT DISTINCT "productId" id FROM product_size_category WHERE "categoryId" = $1`, [type[t]])).map((r) => Number(r.id));
  await ds.transaction((m) => admin.refreshProductSummary(m, ids));
}
// whole minutes, as the admin form sends them
const minute = (ms: number) => Math.floor(ms / 60_000) * 60_000;
const iso = (msFromNow: number) => new Date(minute(Date.now() + msFromNow)).toISOString();
const DAY = 24 * 3600 * 1000;

async function expectVariantsOk() {
  const r = await checkVariants(q);
  expect({ summary: r.productSummaryMismatch, ok: r.ok }).toEqual({ summary: [], ok: true });
}

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const { AdminService } = await import('src/Admin/Services/admin.service');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ logger: ['error'] });
  app.setGlobalPrefix('api');
  await app.init();
  ds = app.get(DataSource);
  const [{ current_database }] = await q('SELECT current_database()');
  if (current_database !== TEST_DB) throw new Error(`Connected to "${current_database}" - aborting`);
  admin = app.get(AdminService, { strict: false });

  const [{ id: ownerRoleId }] = await q('SELECT id FROM roles WHERE key = $1', [OWNER_ROLE_KEY]);
  const password = 'E2e-Discount-Pass-2026';
  const email = 'e2e-discount-owner@test.local';
  await q(
    `INSERT INTO users (name, email, password, role, "uniqueId", "staffRoleId", "staffActive")
     VALUES ('owner', $1, $2, 'admin', $3, $4, true)`,
    [email, await bcrypt.hash(password, 10), `e2e-${email}`, ownerRoleId],
  );
  token = (await request(app.getHttpServer()).post('/api/admin/signin').send({ email, password })).body?.access_token;
  if (!token) throw new Error('signin failed');

  const [cat] = await q(`INSERT INTO category (name) VALUES ('T-Shirt') RETURNING id`);
  const [sub] = await q(`INSERT INTO "sub-category" (name, "categoryId") VALUES ('Graphic', $1) RETURNING id`, [cat.id]);
  for (const t of ['men', 'women', 'bigboss', 'empty']) {
    [{ id: type[t] }] = await q(`INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ($1, $2) RETURNING id`, [t, sub.id]);
  }
  for (const s of ['S', 'M', 'L']) [{ id: size[s] }] = await q(`INSERT INTO size (name) VALUES ($1) RETURNING id`, [s]);
  await q(`INSERT INTO colors (name, "colorCode") VALUES ('Black', '#000')`);
  await q(`INSERT INTO "delivery-status" (id, name) VALUES (1, 'Pending'), (7, 'Cancelled')`);
  await q(`INSERT INTO "payment-method" (id, name) VALUES (1, 'Cash on delivery'), (8, 'Pay at pickup')`);
});

afterAll(async () => {
  await app?.close();
  for (const f of createdFiles) fs.rmSync(f, { force: true });
});

/* ================================================================== */

describe('a product type discount', () => {
  let A: number; // men, own 12%
  let B: number; // men + women, no own discount
  let C: number; // women only

  beforeAll(async () => {
    A = await product([['men', [['M', 5]]]], { discountPercentage: 12 });
    B = await product([['men', [['M', 5]]], ['women', [['M', 5]]]]);
    C = await product([['women', [['M', 5]]]]);
  });

  it('preview counts products, and those with their own discount', async () => {
    const r = await call('get', `/admin/update-discount/preview?categoryIds=${type.men}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ productTypeCount: 1, productCount: 2, productsWithOwnDiscount: 1 });
  });

  it('is saved on the type with its window; the products\' own discounts are NOT touched', async () => {
    const startsAt = iso(-3600_000).replace('Z', '+00:00');
    const endsAt = iso(7 * DAY);
    const r = await call('put', '/admin/update-discount', {
      categoryIds: [type.men],
      discountPercentage: 10,
      startsAt,
      endsAt,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ updatedCount: 1, productCount: 2 });
    expect((await row(A)).discountPercentage).toBe(12);
    expect((await row(B)).discountPercentage).toBe(0);
    // every product in the type carries the copy at once
    expect((await row(B)).typeDiscounts).toEqual([
      { typeId: type.men, percent: 10, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString() },
    ]);
    expect((await row(C)).typeDiscounts).toEqual([]);
    const list = await call('get', '/admin/discounts/product-types');
    expect(list.body.find((t) => t.id === type.men)).toMatchObject({ discountPercentage: 10, status: 'live', productCount: 2 });
    await expectVariantsOk();
  });

  it('checkout charges the HIGHER one: A keeps its own 12%, B gets the type\'s 10%', async () => {
    const a = await cartLine(A, 'men');
    const b = await cartLine(B, 'women'); // bought under Women: still a Men product
    await order([a.id, b.id], { expectedItemsTotal: 880 + 900 });
    expect(await lineOf(a.id)).toMatchObject({ isBought: true, unitPrice: 880, totalPrice: 880, discountPercent: 12, discountSource: 'product' });
    expect(await lineOf(b.id)).toMatchObject({ unitPrice: 900, discountPercent: 10, discountSource: 'type' });
  });

  it('two types: the highest of all, never added (user: 30 vs 12 vs 10 = 30)', async () => {
    await call('put', '/admin/update-discount', { categoryIds: [type.women], discountPercentage: 30 });
    const a = await cartLine(A, 'men'); // A is not in Women: 12
    const b = await cartLine(B, 'men'); // B is in Men (10) and Women (30): 30
    await order([a.id, b.id]);
    expect(await lineOf(a.id)).toMatchObject({ unitPrice: 880, discountPercent: 12 });
    expect(await lineOf(b.id)).toMatchObject({ unitPrice: 700, discountPercent: 30, discountSource: 'type' });
  });

  it('a scheduled discount does not count yet; an ended one no longer does', async () => {
    await setTypeWindow('women', 30, iso(DAY), null); // starts tomorrow
    const b1 = await cartLine(B, 'women');
    await order([b1.id]);
    expect(await lineOf(b1.id)).toMatchObject({ unitPrice: 900, discountPercent: 10 }); // Men's 10
    await setTypeWindow('men', 10, null, iso(-60_000)); // ended a minute ago
    const b2 = await cartLine(B, 'women');
    await order([b2.id]);
    expect(await lineOf(b2.id)).toMatchObject({ unitPrice: 1000, discountPercent: 0, discountSource: null });
    await expectVariantsOk();
  });

  it('0 removes it (and its dates) from the type and every product\'s copy', async () => {
    const r = await call('put', '/admin/update-discount', { categoryIds: [type.men, type.women], discountPercentage: 0 });
    expect(r.status).toBe(200);
    expect(await q(`SELECT "discountPercentage" p, "discountStartsAt" s, "discountEndsAt" e FROM "sub-sub-category" WHERE id = ANY($1::int[])`, [[type.men, type.women]]))
      .toEqual([{ p: 0, s: null, e: null }, { p: 0, s: null, e: null }]);
    expect((await row(B)).typeDiscounts).toEqual([]);
    await expectVariantsOk();
  });

  it('refuses bad input and changes nothing', async () => {
    const before = await q(`SELECT id, "discountPercentage" FROM "sub-sub-category" ORDER BY id`);
    for (const [body, status] of [
      [{ categoryIds: [type.men], discountPercentage: 12.5 }, 400],
      [{ categoryIds: [type.men], discountPercentage: 101 }, 400],
      [{ categoryIds: [], discountPercentage: 10 }, 400],
      [{ categoryIds: [type.men, 999999], discountPercentage: 10 }, 404],
      [{ categoryIds: [type.men], discountPercentage: 10, startsAt: '2026-12-10T10:00' }, 400], // no time zone
      [{ categoryIds: [type.men], discountPercentage: 10, startsAt: iso(2 * DAY), endsAt: iso(DAY) }, 400],
      [{ categoryIds: [type.men], discountPercentage: 10, endsAt: iso(-DAY) }, 400], // already over
      [{ categoryIds: [type.men], discountPercentage: 10, extra: 1 }, 400],
      [{ categoryIds: [type.men], discountPercentage: 10, startsAt: '2030-01-01T10:00:30+06:00' }, 400], // seconds
    ] as [any, number][]) {
      const r = await call('put', '/admin/update-discount', body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), status]);
    }
    expect(await q(`SELECT id, "discountPercentage" FROM "sub-sub-category" ORDER BY id`)).toEqual(before);
  });

  it('is audited under the same action name as before', async () => {
    const rows = await q(`SELECT changes FROM audit_logs WHERE action = 'pricing.bulk_discount' AND success = true ORDER BY id`);
    expect(rows[0].changes).toMatchObject({ categoryIds: [type.men], discountPercentage: 10, updatedCount: 1, productCount: 2 });
  });
});

describe('the checkout guard (expectedItemsTotal)', () => {
  let P: number;
  beforeAll(async () => {
    P = await product([['bigboss', [['L', 4]]]], { discountPercentage: 5 }); // 950
  });

  it('a total the shopper did not see is refused, and NOTHING changes', async () => {
    const c = await cartLine(P, 'bigboss', 'L', 2);
    const stock = await stockOf(P);
    const orders = Number((await q(`SELECT count(*) n FROM "buying-history"`))[0].n);
    await expect(order([c.id], { expectedItemsTotal: 2000 })).rejects.toMatchObject({ status: 409 });
    await expect(order([c.id], { expectedItemsTotal: 2000 })).rejects.toThrow(/now come to ৳1900, not ৳2000/);
    expect(await stockOf(P)).toBe(stock);
    expect((await lineOf(c.id)).isBought).toBe(false);
    expect(Number((await q(`SELECT count(*) n FROM "buying-history"`))[0].n)).toBe(orders);
    // the right total goes through
    await order([c.id], { expectedItemsTotal: 1900 });
    expect(await lineOf(c.id)).toMatchObject({ isBought: true, totalPrice: 1900 });
    expect(await stockOf(P)).toBe(stock - 2);
  });

  it('a discount that started while checking out is caught', async () => {
    const c = await cartLine(P, 'bigboss', 'L', 1);
    await call('put', '/admin/update-discount', { categoryIds: [type.bigboss], discountPercentage: 20 }); // now 800
    await expect(order([c.id], { expectedItemsTotal: 950 })).rejects.toMatchObject({ status: 409 });
    await order([c.id], { expectedItemsTotal: 800 });
    expect(await lineOf(c.id)).toMatchObject({ unitPrice: 800, discountPercent: 20, discountSource: 'type' });
    await call('put', '/admin/update-discount', { categoryIds: [type.bigboss], discountPercentage: 0 });
  });

  it('a bad total is a 400', async () => {
    const c = await cartLine(P, 'bigboss', 'L', 1);
    for (const bad of [-1, 1.5, 'x']) {
      await expect(order([c.id], { expectedItemsTotal: bad })).rejects.toMatchObject({ status: 400 });
    }
    expect((await lineOf(c.id)).isBought).toBe(false);
  });
});

describe('a product\'s own discount window (product forms)', () => {
  let P: number;
  const form = () => ({ catsInfo: catsInfo([['men', [['S', 3]]]]), name: 'Window Tee' });
  beforeAll(async () => {
    P = await product([['men', [['S', 3]]]]);
  });

  it('saves a Bangladesh-time window; checkout follows it', async () => {
    const startsAt = '2020-01-01T10:00:00+06:00';
    const endsAt = iso(DAY);
    await admin.updateProduct(P, { ...form(), discountPercentage: '15', discountStartsAt: startsAt, discountEndsAt: endsAt }, null);
    const r = await row(P);
    expect([r.discountPercentage, new Date(r.discountStartsAt).toISOString(), new Date(r.discountEndsAt).toISOString()])
      .toEqual([15, new Date(startsAt).toISOString(), endsAt]);
    const c = await cartLine(P, 'men', 'S');
    await order([c.id]);
    expect(await lineOf(c.id)).toMatchObject({ unitPrice: 850, discountSource: 'product' });
  });

  it('a form that sends no dates keeps the window; 0 clears it', async () => {
    await admin.updateProduct(P, { ...form(), discountPercentage: '15' }, null);
    expect((await row(P)).discountEndsAt).not.toBeNull();
    await admin.updateProduct(P, { ...form(), discountPercentage: '0' }, null);
    const r = await row(P);
    expect([r.discountPercentage, r.discountStartsAt, r.discountEndsAt]).toEqual([0, null, null]);
  });

  it('re-saving after the sale ended keeps that end; a NEW past end is refused', async () => {
    const ended = new Date(Date.now() - DAY);
    await q(`UPDATE product SET "discountPercentage" = 20, "discountEndsAt" = $2 WHERE id = $1`, [P, ended]);
    await admin.updateProduct(P, { ...form(), name: 'Renamed' }, null);
    expect(new Date((await row(P)).discountEndsAt).getTime()).toBe(ended.getTime());
    await expect(
      admin.updateProduct(P, { ...form(), discountPercentage: '20', discountEndsAt: iso(-2 * DAY) }, null),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      admin.updateProduct(P, { ...form(), discountPercentage: '20', discountStartsAt: '2026-12-10 10:00' }, null),
    ).rejects.toThrow(/time zone/);
    await expect(admin.updateProduct(P, { ...form(), discountPercentage: '7.5' }, null)).rejects.toMatchObject({ status: 400 });
  });

  it('the old create form can\'t set the server\'s copies', async () => {
    const id = await product([['men', [['S', 1]]]], {
      typeDiscounts: [{ typeId: 1, percent: 90, startsAt: null, endsAt: null }],
      mergedIntoId: 1,
    });
    const r = await row(id);
    expect([r.typeDiscounts, r.mergedIntoId]).toEqual([[], null]);
    await expect(product([['men', [['S', 1]]]], { discountPercentage: 150 })).rejects.toMatchObject({ status: 400 });
  });
});

describe('clearing products\' own discounts', () => {
  let X: number;
  let Y: number;
  let Z: number;
  beforeAll(async () => {
    X = await product([['empty', [['S', 1]]]], { discountPercentage: 25 });
    Y = await product([['empty', [['S', 1]]]], { discountPercentage: 5 });
    Z = await product([['men', [['S', 1]]]], { discountPercentage: 40 }); // another type
  });

  it('lists the products in the types that have their own discount', async () => {
    const r = await call('get', `/admin/discounts/own?categoryIds=${type.empty}`);
    expect(r.status).toBe(200);
    expect(r.body.map((p) => [p.id, p.discountPercentage, p.status]).sort()).toEqual([[X, 25, 'live'], [Y, 5, 'live']].sort());
  });

  it('clears exactly the chosen ones still in those types; others are never touched', async () => {
    const r = await call('post', '/admin/discounts/own/clear', { categoryIds: [type.empty], productIds: [X, Z] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ clearedIds: [X], clearedCount: 1 });
    expect([(await row(X)).discountPercentage, (await row(Y)).discountPercentage, (await row(Z)).discountPercentage]).toEqual([0, 5, 40]);
    const [audit] = await q(`SELECT changes FROM audit_logs WHERE action = 'pricing.clear_own_discounts' ORDER BY id DESC LIMIT 1`);
    expect(audit.changes).toMatchObject({ productIds: [X, Z], clearedIds: [X] });
  });

  it('refuses an empty or bad list', async () => {
    expect((await call('post', '/admin/discounts/own/clear', { categoryIds: [type.empty], productIds: [] })).status).toBe(400);
    expect((await call('post', '/admin/discounts/own/clear', { categoryIds: [type.empty], productIds: ['a'] })).status).toBe(400);
  });
});

describe('access', () => {
  it('the server clock is public; everything else needs a signed-in admin', async () => {
    const t = await call('get', '/admin/server-time', undefined, false);
    expect(t.status).toBe(200);
    expect(Math.abs(Date.parse(t.body.serverNow) - Date.now())).toBeLessThan(10_000);
    for (const [m, p] of [
      ['get', '/admin/discounts/product-types'],
      ['get', `/admin/discounts/own?categoryIds=${type.men}`],
      ['post', '/admin/discounts/own/clear'],
      ['put', '/admin/update-discount'],
    ] as ['get' | 'post' | 'put', string][]) {
      expect([p, (await call(m, p, {}, false)).status]).toEqual([p, 401]);
    }
  });

  it('the data stays consistent', async () => {
    await expectVariantsOk();
  });
});
