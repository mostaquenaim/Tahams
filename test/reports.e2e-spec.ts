/* Admin reports, end to end against a real Postgres database.
 *
 * The orders are made through the real checkout, return-request, approve,
 * cancel and return code (so the report reads exactly what the app
 * writes); then their dates are pinned to fixed Bangladesh times so every
 * expected number below can be worked out by hand. Every expected value is
 * written out from the fixture table, NOT taken from the code under test.
 *
 * Database: <DB_NAME from .env>_reports_e2e (or REPORTS_E2E_DB_NAME),
 * created if missing and WIPED on every run. Refuses names not ending in
 * _e2e / _test, and non-local hosts.
 *
 *   npm run test:reports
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
import { OWNER_ROLE_KEY, P } from 'src/Rbac/permissions';
import type { AdminService as AdminServiceType } from 'src/Admin/Services/admin.service';
import type { ReportsService as ReportsServiceType } from 'src/Admin/reports/reports.service';
import { orderTimeOffsetMinutes, parseRange } from 'src/Admin/reports/report-range';

jest.setTimeout(10 * 60 * 1000);

const envFile = dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.REPORTS_E2E_DB_NAME || `${BASE_DB}_reports_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB)) {
  throw new Error(`Refusing to run: test database "${TEST_DB}" must end in _e2e or _test`);
}
if (TEST_DB === BASE_DB) throw new Error('Refusing to run: test database equals the app database');
if (!['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST))) {
  throw new Error(`Refusing to run against non-local DB host "${DB_HOST}"`);
}
process.env.DB_NAME = TEST_DB; // before AppModule is imported
// The fixture pins dates as Bangladesh wall-clock time, so this suite must run
// on a machine set to Bangladesh time (the reports read the server clock).
if (new Date().getTimezoneOffset() !== -360) {
  throw new Error('Run test:reports on a machine set to Bangladesh time (UTC+6)');
}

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
let reports: ReportsServiceType;
const q = (sql: string, params?: any[]) => ds.query(sql, params);

const PASSWORD = 'E2e-Reports-Pass-2026';
let ownerToken: string;
let limitedToken: string; // reports + customers + inventory, no finance / contact / export
let noReportsToken: string; // everything but reports:view
let customerToken: string;

const get = async (path: string, token: string | null = ownerToken) => {
  let r = request(app.getHttpServer()).get(`/api${path}`);
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  const res = await r;
  return { status: res.status, body: res.body };
};

const R = 'from=2026-11-01&to=2026-12-10';
// 2026-12-12 12:00 in Bangladesh: "now" for stuck orders and dead stock
const FIXED_NOW = Date.UTC(2026, 11, 12, 6, 0);

/* ---------------- fixture helpers ---------------- */

const type: Record<string, number> = {};
const size: Record<string, number> = {};
const UPLOADS = join(process.cwd(), 'uploads');
const createdFiles: string[] = [];
async function makeImage(): Promise<string> {
  if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });
  const name = `e2e-reports-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
  await sharp({ create: { width: 4, height: 4, channels: 3, background: '#888' } }).png().toFile(join(UPLOADS, name));
  createdFiles.push(join(UPLOADS, name));
  for (const dir of ['thumb', 'side-thumb']) createdFiles.push(join(UPLOADS, dir, name.replace(/\.png$/, '.webp')));
  return name;
}

async function product(name: string, color: string, t: string, sizes: [string, number][], extra: Record<string, any> = {}) {
  const p: any = await admin.createNewProduct({
    name,
    serialNo: name,
    description: 'e2e',
    color,
    catsInfo: JSON.stringify([type[t], ...sizes.map(([s, n]) => [size[s], n])]),
    filename: await makeImage(),
    sellingPrice: 1000,
    discountPercentage: 0,
    vatPercentage: 0,
    publishable: true,
    ...extra,
  });
  const [row] = await q(`SELECT id, "productId" AS slug FROM product WHERE id = $1`, [p.id]);
  return { id: Number(row.id), slug: row.slug as string, t };
}

type Prod = Awaited<ReturnType<typeof product>>;
const line = async (p: Prod, s: string, qty: number, email: string) =>
  ((await admin.createNewCart({ productId: p.slug, category: type[p.t], size: s, Quantity: qty, customerEmail: email })) as any)
    .id as number;

async function order(
  lines: [Prod, string, number][],
  who: { email: string; name: string; phone: string },
  opts: { pickup?: boolean } = {},
) {
  const carts = [];
  for (const [p, s, n] of lines) carts.push(await line(p, s, n, who.email));
  const o: any = await admin.createNewBuy({
    carts,
    fullName: who.name,
    phone_no: who.phone,
    address: 'Road 1',
    region: 'Dhaka',
    city: 'Dhaka - North',
    isPickup: !!opts.pickup,
    pickupCenter: opts.pickup ? 'Showroom' : undefined,
    deliveryFee: opts.pickup ? 0 : 80,
    paymentMethodId: opts.pickup ? 8 : 1,
  });
  return { id: Number(o.id), token: o.trackingToken as string, carts, who };
}

/** Pin order dates to fixed Bangladesh wall-clock times. */
async function setDates(id: number, dates: Record<string, string | null>) {
  for (const [col, val] of Object.entries(dates)) {
    if (!/^[A-Za-z]+$/.test(col)) throw new Error(col);
    await q(`UPDATE "buying-history" SET "${col}" = $2 WHERE id = $1`, [id, val]);
  }
}

const alice = { email: 'alice@test.local', name: 'Alice A', phone: '01711111111' };
const bob = { email: 'bob@test.local', name: 'Bob B', phone: '01733333333' };
const carol = { email: 'carol@test.local', name: 'Carol C', phone: '01744444444' };
const dave = { email: 'dave@test.local', name: 'Dave D', phone: '01755555555' };
const guest1 = { email: 'guest-11111111-1111-4111-8111-111111111111@tahamsbd.com', name: 'Guest One', phone: '01722222222' };
const guest2 = { email: 'guest-22222222-2222-4222-8222-222222222222@tahamsbd.com', name: 'Guest Two', phone: '01722222222' };

let P1: Prod; // "Report Tee Alpha"   women, Black, S 20, M 20, ৳1000
let P2: Prod; // "Report Tee Bravo"   men (type discount 20%), Navy, M 10 -> ৳800
let P3: Prod; // "Report Tee Charlie" women, Black, own discount 10% -> ৳900, M 3, L 0
let P4: Prod; // "Report Tee Delta"   women, Navy, S 7, never sold
const O: Record<string, Awaited<ReturnType<typeof order>>> = {};

/* ---------------- setup ---------------- */

async function makeStaff(email: string, roleName: string, permissions: string[]) {
  const role = await request(app.getHttpServer())
    .post('/api/admin/roles')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: roleName, permissions });
  if (role.status !== 201) throw new Error(`role: ${role.status} ${JSON.stringify(role.body)}`);
  const staff = await request(app.getHttpServer())
    .post('/api/admin/staff')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: roleName, email, password: PASSWORD, roleId: role.body.id });
  if (staff.status !== 201) throw new Error(`staff: ${staff.status} ${JSON.stringify(staff.body)}`);
  return signin(email);
}

async function signin(email: string) {
  const res = await request(app.getHttpServer()).post('/api/admin/signin').send({ email, password: PASSWORD });
  if (!res.body?.access_token) throw new Error(`signin ${email}: ${JSON.stringify(res.body)}`);
  return res.body.access_token as string;
}

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const { AdminService } = await import('src/Admin/Services/admin.service');
  const { ReportsService } = await import('src/Admin/reports/reports.service');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ logger: ['error'] });
  app.setGlobalPrefix('api');
  await app.init();
  ds = app.get(DataSource);
  const [{ current_database }] = await q('SELECT current_database()');
  if (current_database !== TEST_DB) throw new Error(`Connected to "${current_database}" - aborting`);
  admin = app.get(AdminService, { strict: false });
  reports = app.get(ReportsService, { strict: false });

  // people
  const [{ id: ownerRoleId }] = await q('SELECT id FROM roles WHERE key = $1', [OWNER_ROLE_KEY]);
  const hash = await bcrypt.hash(PASSWORD, 10);
  await q(
    `INSERT INTO users (name, email, password, role, "uniqueId", "staffRoleId", "staffActive")
     VALUES ('owner', 'e2e-reports-owner@test.local', $1, 'admin', 'e2e-reports-owner', $2, true),
            ('cust', 'e2e-reports-customer@test.local', $1, 'customer', 'e2e-reports-customer', NULL, true)`,
    [hash, ownerRoleId],
  );
  ownerToken = await signin('e2e-reports-owner@test.local');
  customerToken = await signin('e2e-reports-customer@test.local');
  limitedToken = await makeStaff('e2e-limited@test.local', 'E2E Limited', [
    P.REPORTS_VIEW,
    P.CUSTOMERS_VIEW,
    P.INVENTORY_VIEW,
  ]);
  noReportsToken = await makeStaff('e2e-noreports@test.local', 'E2E No Reports', [
    P.FINANCE_VIEW,
    P.CUSTOMERS_VIEW,
    P.INVENTORY_VIEW,
    P.CUSTOMERS_CONTACT,
    P.REPORTS_EXPORT,
  ]);

  // catalogue
  const [cat] = await q(`INSERT INTO category (name) VALUES ('T-Shirt') RETURNING id`);
  const [sub] = await q(`INSERT INTO "sub-category" (name, "categoryId") VALUES ('Plain', $1) RETURNING id`, [cat.id]);
  for (const [k, n] of [['men', "Men's Tees"], ['women', "Women's Tees"]]) {
    [{ id: type[k] }] = await q(`INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ($1, $2) RETURNING id`, [n, sub.id]);
  }
  for (const s of ['S', 'M', 'L']) [{ id: size[s] }] = await q(`INSERT INTO size (name) VALUES ($1) RETURNING id`, [s]);
  await q(`INSERT INTO colors (name, "colorCode") VALUES ('Black', '#000'), ('Navy', '#001f3f')`);
  await q(
    `INSERT INTO "delivery-status" (id, name) VALUES
       (1, 'Pending'), (2, 'Processing'), (3, 'Ready to Ship'), (4, 'Dropped off'),
       (6, 'Delivered'), (7, 'Cancelled'), (8, 'Product Returned')`,
  );
  await q(`INSERT INTO "payment-method" (id, name) VALUES (1, 'Cash on delivery'), (8, 'Pay at pickup')`);

  P1 = await product('Report Tee Alpha', 'Black', 'women', [['S', 20], ['M', 20]]);
  P2 = await product('Report Tee Bravo', 'Navy', 'men', [['M', 10]]);
  P3 = await product('Report Tee Charlie', 'Black', 'women', [['M', 3], ['L', 0]], { discountPercentage: 10 });
  P4 = await product('Report Tee Delta', 'Navy', 'women', [['S', 7]]);
  // men's tees: 20% off, no dates (as the update-discount page saves it)
  await q(`UPDATE "sub-sub-category" SET "discountPercentage" = 20 WHERE id = $1`, [type.men]);
  await ds.transaction((m) => admin.refreshProductSummary(m, [P1.id, P2.id, P3.id, P4.id]));

  /* The orders (Bangladesh wall-clock times), range 2026-11-01..2026-12-10:
   *
   *  O0 alice  10-31 23:59:59  P1 S x1 = 1000      + 80  active   (BEFORE the range)
   *  O1 alice  11-01 00:00:00  P1 S x2 = 2000      + 80  Delivered, every step dated
   *                            P2 M x1 =  800 type
   *  O2 alice  11-15 12:00     P1 M x3 = 3000      + 80  1 approved back ("Too big") -> 2000
   *  O3 guest1 11-20 09:00     P3 M x1 =  900 prod + 80  Cancelled before shipping -> 0 + 0
   *  O4 guest2 11-30 23:30     P2 M x2 = 1600 type + 0   pickup, pay at pickup, phone "+880 1722-222222"
   *  O5 guest1 12-01 00:30     P1 S x1 = 1000      + 80  Chattogram
   *                            P3 M x1 =  900 prod
   *  O6 bob    12-05 10:00     P1 M x1 = 1000      + 80  dropped off, then Returned -> 0 + 80
   *  O7 carol  12-08 11:00     P2 M x1 =  800      + 80  "old" line: nothing saved at checkout
   *  O8 dave   12-09 10:00     P1 S x1             + 80  DRAFT
   *  O9 dave   12-11 00:00     P1 S x1 = 1000      + 80  AFTER the range
   */
  O.o0 = await order([[P1, 'S', 1]], alice);
  O.o1 = await order([[P1, 'S', 2], [P2, 'M', 1]], alice);
  O.o2 = await order([[P1, 'M', 3]], alice);
  O.o3 = await order([[P3, 'M', 1]], guest1);
  O.o4 = await order([[P2, 'M', 2]], guest2, { pickup: true });
  O.o5 = await order([[P1, 'S', 1], [P3, 'M', 1]], guest1);
  O.o6 = await order([[P1, 'M', 1]], bob);
  O.o7 = await order([[P2, 'M', 1]], carol);
  O.o8 = await order([[P1, 'S', 1]], dave);
  O.o9 = await order([[P1, 'S', 1]], dave);

  // O2: one unit back, approved
  const req2 = (await admin.confirmReturnOrCancellation([{ cartId: O.o2.carts[0], quantity: 1 }], 'Too big', O.o2.token, alice.email)) as any;
  await admin.updateApproveReq(req2.createdReturns[0].id);
  // O5: a request still waiting (same reason, typed differently)
  await admin.confirmReturnOrCancellation([{ cartId: O.o5.carts[0], quantity: 1 }], '  too big ', O.o5.token, guest1.email);
  // O4: a request the shop refused
  const req4 = (await admin.confirmReturnOrCancellation([{ cartId: O.o4.carts[0], quantity: 1 }], 'Wrong colour', O.o4.token, guest2.email)) as any;
  await q(`UPDATE "returnORcancel" SET "rejectedAt" = now(), "rejectNote" = 'e2e' WHERE id = $1`, [req4.createdReturns[0].id]);

  // O3 cancelled before shipping; O6 dropped off then returned (real status code)
  await admin.updateBuyingHistoryStatusByToken(O.o3.token, { dateKey: 'cancelDate', statusName: 'Cancelled', cancelDate: new Date().toISOString() });
  await admin.updateBuyingHistoryStatusByToken(O.o6.token, { dateKey: 'droppedOffDate', statusName: 'Dropped off', droppedOffDate: new Date().toISOString() });
  await admin.updateBuyingHistoryStatusByToken(O.o6.token, { dateKey: 'returnDate', statusName: 'Returned', returnDate: new Date().toISOString() });

  // pin the dates
  await setDates(O.o0.id, { BuyingDate: '2026-10-31 23:59:59' });
  await setDates(O.o1.id, {
    BuyingDate: '2026-11-01 00:00:00',
    receivedDate: '2026-11-01 02:00:00', // +2 h
    processedDate: '2026-11-01 05:00:00', // +3 h
    readyToShipDate: '2026-11-01 11:00:00', // +6 h
    droppedOffDate: '2026-11-01 17:00:00', // +6 h  (17 h after placing)
    outDate: '2026-11-02 09:00:00', // +16 h
    deliveredDate: '2026-11-02 15:00:00', // +6 h  (39 h after placing)
  });
  await q(`UPDATE "buying-history" SET "deliveryStatusId" = 6 WHERE id = $1`, [O.o1.id]);
  await setDates(O.o2.id, {
    BuyingDate: '2026-11-15 12:00:00',
    receivedDate: '2026-11-15 16:00:00', // +4 h; processed skipped
    readyToShipDate: '2026-11-16 12:00:00',
  });
  await setDates(O.o3.id, { BuyingDate: '2026-11-20 09:00:00', cancelDate: '2026-11-20 10:00:00' });
  // received recorded BEFORE the order was placed: a data error, not averaged
  await setDates(O.o4.id, { BuyingDate: '2026-11-30 23:30:00', receivedDate: '2026-11-30 20:00:00' });
  await q(`UPDATE "buying-history" SET phone_no = '+880 1722-222222' WHERE id = $1`, [O.o4.id]);
  await setDates(O.o5.id, { BuyingDate: '2026-12-01 00:30:00' });
  await q(`UPDATE "buying-history" SET region = 'Chattogram', city = 'Chattogram City' WHERE id = $1`, [O.o5.id]);
  await setDates(O.o6.id, {
    BuyingDate: '2026-12-05 10:00:00',
    droppedOffDate: '2026-12-06 10:00:00', // 24 h after placing
    returnDate: '2026-12-07 10:00:00',
  });
  await setDates(O.o7.id, { BuyingDate: '2026-12-08 11:00:00' });
  // O7: as an order from before the app saved the original line
  await q(
    `UPDATE cart SET "orderedQuantity" = NULL, "orderedTotalPrice" = NULL, "unitPrice" = NULL,
            "discountPercent" = NULL, "discountSource" = NULL, "variantId" = NULL, "colorName" = NULL
      WHERE "historyId" = $1`,
    [O.o7.id],
  );
  await setDates(O.o8.id, { BuyingDate: '2026-12-09 10:00:00' });
  await q(`UPDATE "buying-history" SET "isDraft" = true WHERE id = $1`, [O.o8.id]);
  await setDates(O.o9.id, { BuyingDate: '2026-12-11 00:00:00' });
});

afterAll(async () => {
  await app?.close();
  for (const f of createdFiles) fs.rmSync(f, { force: true });
});

/* ================================================================== */

describe('fixture sanity (what the app itself wrote)', () => {
  it('prices, discounts and cancel/return effects are as the table says', async () => {
    const lines = await q(
      `SELECT c."historyId" h, c."Quantity" q, c."totalPrice" t, c."orderedTotalPrice" ot, c."discountSource" src
         FROM cart c WHERE c."isBought" ORDER BY c.id`,
    );
    const byOrder = (id: number) => lines.filter((l) => Number(l.h) === id);
    expect(byOrder(O.o1.id).map((l) => [l.q, l.t, l.src])).toEqual([[2, 2000, null], [1, 800, 'type']]);
    expect(byOrder(O.o2.id).map((l) => [l.q, l.t, l.ot])).toEqual([[2, 2000, 3000]]);
    expect(byOrder(O.o3.id).map((l) => [l.q, l.t, l.ot])).toEqual([[0, 0, 900]]);
    expect(byOrder(O.o5.id).map((l) => [l.t, l.src])).toEqual([[1000, null], [900, 'product']]);
    expect(byOrder(O.o6.id).map((l) => [l.q, l.t, l.ot])).toEqual([[0, 0, 1000]]);
    const fees = await q(`SELECT id, "deliveryFee" f FROM "buying-history" WHERE id = ANY($1) ORDER BY id`, [[O.o3.id, O.o6.id]]);
    expect(fees.map((r) => r.f)).toEqual([0, 80]); // dropped (never shipped) / kept (shipped)
  });
});

describe('access', () => {
  const ALL = ['sales', 'products', 'inventory', 'customers', 'operations'];

  it('no token: 401; a customer: 403; staff without reports:view: 403 on every report', async () => {
    for (const r of ALL) {
      expect((await get(`/admin/reports/${r}?${R}`, null)).status).toBe(401);
      expect((await get(`/admin/reports/${r}?${R}`, customerToken)).status).toBe(403);
      expect((await get(`/admin/reports/${r}?${R}`, noReportsToken)).status).toBe(403);
    }
  });

  it('without finance:view: no sales or products; inventory, customers and operations open', async () => {
    expect((await get(`/admin/reports/sales?${R}`, limitedToken)).status).toBe(403);
    expect((await get(`/admin/reports/products?${R}`, limitedToken)).status).toBe(403);
    expect((await get(`/admin/reports/inventory?${R}`, limitedToken)).status).toBe(200);
    expect((await get(`/admin/reports/customers?${R}`, limitedToken)).status).toBe(200);
    expect((await get(`/admin/reports/operations?${R}`, limitedToken)).status).toBe(200);
  });

  it('the Owner opens every report', async () => {
    for (const r of ALL) expect((await get(`/admin/reports/${r}?${R}`)).status).toBe(200);
  });
});

describe('input checks (400)', () => {
  it.each([
    ['from=2026-02-30&to=2026-03-01', /real date/],
    ['from=2026-12-01', /both/],
    ['from=2026-12-02&to=2026-12-01', /on or before/],
    ['from=2025-01-01&to=2027-01-02', /at most 731/],
    [`${R}&groupBy=year`, /groupBy/],
    [`${R}&page=0`, /page/],
    [`${R}&pageSize=501`, /pageSize/],
    [`${R}&sort=units;DROP TABLE cart`, /sort/],
    [`${R}&dir=sideways`, /dir/],
    [`from=2026-11-01'%20OR%201=1--&to=2026-12-10`, /real date/],
  ])('products?%s', async (qs, msg) => {
    const res = await get(`/admin/reports/products?${qs}`);
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(msg);
  });

  it('stays bounded: two years is allowed, a day more is not', async () => {
    expect((await get('/admin/reports/sales?from=2025-01-01&to=2026-12-31')).status).toBe(200);
    expect((await get('/admin/reports/sales?from=2024-12-31&to=2026-12-31')).status).toBe(200); // 731 days (2024 leap)
    expect((await get('/admin/reports/sales?from=2024-12-30&to=2026-12-31')).status).toBe(400); // 732
  });

  it('search text is data, never SQL', async () => {
    const res = await get(`/admin/reports/products?${R}&q=${encodeURIComponent("'; DROP TABLE cart; --")}`);
    expect(res.status).toBe(200);
    expect(res.body.products.total).toBe(0);
    expect((await q(`SELECT count(*)::int n FROM cart`))[0].n).toBeGreaterThan(0);
    const pct = await get(`/admin/reports/products?${R}&q=%25`); // a literal %, not "match all"
    expect(pct.body.products.total).toBe(0);
  });

  it('bigger pages only for staff who may export', async () => {
    expect((await get(`/admin/reports/customers?${R}&pageSize=500`)).status).toBe(200); // Owner
    expect((await get(`/admin/reports/customers?${R}&pageSize=501`)).status).toBe(400);
    expect((await get(`/admin/reports/customers?${R}&pageSize=200`, limitedToken)).status).toBe(400);
    expect((await get(`/admin/reports/customers?${R}&pageSize=100`, limitedToken)).status).toBe(200);
  });

  it('a report runs read-only: a write inside it fails', async () => {
    await expect((reports as any).readOnly((run) => run(`UPDATE cart SET "Quantity" = 99 WHERE id = $1`, [O.o1.carts[0]]))).rejects.toThrow(
      /read-only transaction/,
    );
    expect((await q(`SELECT "Quantity" FROM cart WHERE id = $1`, [O.o1.carts[0]]))[0].Quantity).toBe(2);
  });
});

/* ================================================================== */

describe('sales', () => {
  let body: any;
  beforeAll(async () => {
    const res = await get(`/admin/reports/sales?${R}`);
    expect(res.status).toBe(200);
    body = res.body;
  });

  it('KPIs: counted orders O1 O2 O4 O5 O7 (drafts, cancelled, returned and out-of-range left out)', () => {
    expect(body.range).toMatchObject({ from: '2026-11-01', to: '2026-12-10', days: 40, groupBy: 'day' });
    expect(body.kpis).toEqual({
      // items 2800 + 2000 + 1600 + 1900 + 800; delivery 80 + 80 + 0 + 80 + 80 (once per order)
      revenue: 9420,
      itemsRevenue: 9100,
      deliveryRevenue: 320,
      orders: 5,
      avgOrderValue: 1884,
      unitsSold: 10, // 3 + 2 + 2 + 2 + 1
      deliveredOrders: 1,
      deliveredRevenue: 2880,
      discountedRevenue: 3300, // type 2400 + product 900
      discountedUnits: 4,
      ordersPlaced: 7, // O1..O7
      cancelledOrders: 1,
      returnedOrders: 1,
      removedItemsValue: 2900, // O2 1000 + O3 900 + O6 1000
      removedUnits: 3,
      linesWithoutOriginal: 1, // O7
    });
  });

  it('daily trend: every day of the range, 23:30 and 00:30 on their own Bangladesh days', () => {
    expect(body.trend).toHaveLength(40);
    const nonZero = body.trend.filter((b) => b.orders > 0);
    expect(nonZero).toEqual([
      { bucket: '2026-11-01', orders: 1, revenue: 2880, units: 3 },
      { bucket: '2026-11-15', orders: 1, revenue: 2080, units: 2 },
      { bucket: '2026-11-30', orders: 1, revenue: 1600, units: 2 },
      { bucket: '2026-12-01', orders: 1, revenue: 1980, units: 2 },
      { bucket: '2026-12-08', orders: 1, revenue: 880, units: 1 },
    ]);
    expect(body.trend[0].bucket).toBe('2026-11-01');
    expect(body.trend[39].bucket).toBe('2026-12-10');
  });

  it('weekly (Saturday weeks) and monthly trends', async () => {
    const week = (await get(`/admin/reports/sales?${R}&groupBy=week`)).body.trend;
    expect(week.map((b) => b.bucket)).toEqual(['2026-10-31', '2026-11-07', '2026-11-14', '2026-11-21', '2026-11-28', '2026-12-05']);
    expect(week.map((b) => [b.orders, b.revenue])).toEqual([[1, 2880], [0, 0], [1, 2080], [0, 0], [2, 3580], [1, 880]]);
    const month = (await get(`/admin/reports/sales?${R}&groupBy=month`)).body.trend;
    expect(month).toEqual([
      { bucket: '2026-11', orders: 3, revenue: 6560, units: 7 },
      { bucket: '2026-12', orders: 2, revenue: 2860, units: 3 },
    ]);
  });

  it('by payment method, region and product type', () => {
    expect(body.byPaymentMethod).toEqual([
      { name: 'Cash on delivery', orders: 4, revenue: 7820, share: 0.8301 },
      { name: 'Pay at pickup', orders: 1, revenue: 1600, share: 0.1699 },
    ]);
    expect(body.byRegion).toEqual([
      { region: 'Dhaka', city: 'Dhaka - North', orders: 4, revenue: 7440 },
      { region: 'Chattogram', city: 'Chattogram City', orders: 1, revenue: 1980 },
    ]);
    expect(body.byProductType).toEqual([
      { id: type.women, name: "Women's Tees", units: 6, orders: 3, revenue: 5900 },
      { id: type.men, name: "Men's Tees", units: 4, orders: 3, revenue: 3200 },
    ]);
  });

  it('discount sources: old lines are "none / not recorded", never guessed', () => {
    expect(body.byDiscountSource).toEqual([
      { source: 'none', lines: 4, units: 6, revenue: 5800, avgPercent: null },
      { source: 'type', lines: 2, units: 3, revenue: 2400, avgPercent: 20 },
      { source: 'product', lines: 1, units: 1, revenue: 900, avgPercent: 10 },
    ]);
  });

  it('the range ends are exact: 00:00:00 on the first day is in, 23:59:59 the day before is out', async () => {
    const day1 = (await get('/admin/reports/sales?from=2026-11-01&to=2026-11-01')).body.kpis;
    expect([day1.orders, day1.revenue]).toEqual([1, 2880]); // O1 only, not O0
    const oct31 = (await get('/admin/reports/sales?from=2026-10-31&to=2026-10-31')).body.kpis;
    expect([oct31.orders, oct31.revenue]).toEqual([1, 1080]); // O0
    const dec10 = (await get('/admin/reports/sales?from=2026-12-10&to=2026-12-10')).body.kpis;
    expect(dec10.orders).toBe(0); // O9 is 12-11 00:00
  });

  it('a UTC server (like the live one): every order date shifts by 6 hours', async () => {
    const { ReportsService } = await import('src/Admin/reports/reports.service');
    const onUtcServer: any = new ReportsService(ds);
    onUtcServer.offset = orderTimeOffsetMinutes(0); // what a UTC server reads from its clock
    const shifted = await onUtcServer.sales(parseRange({ from: '2026-11-01', to: '2026-12-10' }));
    // O0 (10-31 23:59:59 -> 11-01 05:59:59) comes in; O4 (11-30 23:30) moves to 12-01
    expect([shifted.kpis.orders, shifted.kpis.revenue]).toEqual([6, 10500]);
    const nonZero = shifted.trend.filter((b) => b.orders > 0).map((b) => [b.bucket, b.orders]);
    expect(nonZero).toEqual([['2026-11-01', 2], ['2026-11-15', 1], ['2026-12-01', 2], ['2026-12-08', 1]]);
  });
});

describe('products (Sales tab)', () => {
  let body: any;
  beforeAll(async () => {
    body = (await get(`/admin/reports/products?${R}`)).body;
  });

  it('per product: sold units and revenue from counted orders; cancelled/returned units from every order', () => {
    const row = (name: string) => body.products.items.find((r) => r.name === name);
    expect(row('Report Tee Alpha')).toMatchObject({
      productId: P1.id, slug: P1.slug, units: 5, revenue: 5000, orders: 3,
      orderedUnits: 7, removedUnits: 2, removedRate: 0.2857, linesWithoutOriginal: 0,
    });
    expect(row('Report Tee Bravo')).toMatchObject({
      units: 4, revenue: 3200, orders: 3, orderedUnits: 3, removedUnits: 0, removedRate: 0, linesWithoutOriginal: 1,
    });
    expect(row('Report Tee Charlie')).toMatchObject({
      units: 1, revenue: 900, orders: 1, orderedUnits: 2, removedUnits: 1, removedRate: 0.5,
    });
    expect(row('Report Tee Delta')).toBeUndefined(); // never ordered
    expect(body.products).toMatchObject({ total: 3, page: 1, pageSize: 25, totalPages: 1 });
  });

  it('top and bottom sellers', () => {
    expect(body.top.map((r) => r.name)).toEqual(['Report Tee Alpha', 'Report Tee Bravo', 'Report Tee Charlie']);
    expect(body.bottom.map((r) => r.name)).toEqual(['Report Tee Charlie', 'Report Tee Bravo', 'Report Tee Alpha']);
  });

  it('colours and sizes (lines with nothing recorded say so)', () => {
    expect(body.byColour).toEqual([
      { name: 'Black', units: 6, revenue: 5900 },
      { name: 'Navy', units: 3, revenue: 2400 },
      { name: 'Not recorded', units: 1, revenue: 800 },
    ]);
    expect(body.bySize).toEqual([
      { name: 'M', units: 7, revenue: 6100 },
      { name: 'S', units: 3, revenue: 3000 },
    ]);
  });

  it("one product's colour x size breakdown", async () => {
    const res = await get(`/admin/reports/products?${R}&productId=${P1.id}`);
    expect(res.body.variants).toEqual([
      { colour: 'Black', size: 'M', units: 2, revenue: 2000, removedUnits: 2 },
      { colour: 'Black', size: 'S', units: 3, revenue: 3000, removedUnits: 0 },
    ]);
  });

  it('sorts, pages and searches', async () => {
    const byRevenueAsc = (await get(`/admin/reports/products?${R}&sort=revenue&dir=asc`)).body.products.items;
    expect(byRevenueAsc.map((r) => r.revenue)).toEqual([900, 3200, 5000]);
    const page2 = (await get(`/admin/reports/products?${R}&pageSize=2&page=2`)).body.products;
    expect(page2).toMatchObject({ total: 3, page: 2, pageSize: 2, totalPages: 2 });
    expect(page2.items.map((r) => r.name)).toEqual(['Report Tee Charlie']);
    const beyond = (await get(`/admin/reports/products?${R}&pageSize=2&page=9`)).body.products;
    expect([beyond.items.length, beyond.total]).toEqual([0, 3]);
    const search = (await get(`/admin/reports/products?${R}&q=brav`)).body.products;
    expect(search.items.map((r) => r.name)).toEqual(['Report Tee Bravo']);
  });
});

describe('inventory', () => {
  const run = (opts: Partial<{ lowStock: number; deadDays: number; list: any; sort: any; dir: any; page: number; pageSize: number }> = {}) =>
    reports.inventory(
      parseRange({ from: '2026-11-01', to: '2026-12-10' }),
      {
        paging: { page: opts.page ?? 1, pageSize: opts.pageSize ?? 25, offset: ((opts.page ?? 1) - 1) * (opts.pageSize ?? 25) },
        lowStock: opts.lowStock ?? 5,
        deadDays: opts.deadDays ?? 30,
        list: opts.list ?? 'all',
        sort: opts.sort ?? 'stock',
        dir: opts.dir ?? 'asc',
      },
      FIXED_NOW,
    );

  it('stock after every sale, cancel, approved return and returned order', async () => {
    const r = await run();
    // P1 S 20-6, P1 M 20-3+1+1-1+1, P2 M 10-4, P3 M 3-1+1-1, P3 L 0, P4 S 7
    expect(r.rows.items.map((x) => [x.product, x.colour, x.size, x.stock])).toEqual([
      ['Report Tee Charlie', 'Black', 'L', 0],
      ['Report Tee Charlie', 'Black', 'M', 2],
      ['Report Tee Bravo', 'Navy', 'M', 6],
      ['Report Tee Delta', 'Navy', 'S', 7],
      ['Report Tee Alpha', 'Black', 'S', 14],
      ['Report Tee Alpha', 'Black', 'M', 18],
    ]);
    expect(r.kpis).toEqual({
      products: 4,
      variants: 6,
      unitsInStock: 47,
      lowStock: 1, // P3 M (2)
      outOfStock: 1, // P3 L
      deadStock: 1, // P4 S: never sold
      unitsSold: 9, // P1 S 3, P1 M 2, P2 M 3, P3 M 1 (O7 has no variant)
      unmatchedUnitsSold: 1,
      unmatchedLines: 1,
    });
  });

  it('sell-through and days of stock left', async () => {
    const rows = (await run()).rows.items;
    const v = (p: string, s: string) => rows.find((x) => x.product === p && x.size === s);
    expect(v('Report Tee Alpha', 'S')).toMatchObject({ sold: 3, sellThrough: 0.1765, daysLeft: 186.7 }); // 3/17; 14 x 40 / 3
    expect(v('Report Tee Delta', 'S')).toMatchObject({ sold: 0, sellThrough: 0, daysLeft: null });
    expect(v('Report Tee Charlie', 'L')).toMatchObject({ sold: 0, sellThrough: null, daysLeft: 0 });
    expect(v('Report Tee Alpha', 'S').lastSoldAt).toBe('2026-12-11 00:00'); // O9 (out of range, still a sale)
    expect(v('Report Tee Alpha', 'M').lastSoldAt).toBe('2026-11-15 12:00'); // O6 returned: not a sale
  });

  it('low / out / dead lists, and a shorter "dead" window', async () => {
    const names = (r) => r.rows.items.map((x) => `${x.product} ${x.size}`);
    expect(names(await run({ list: 'low' }))).toEqual(['Report Tee Charlie M']);
    expect(names(await run({ list: 'out' }))).toEqual(['Report Tee Charlie L']);
    expect(names(await run({ list: 'dead' }))).toEqual(['Report Tee Delta S']);
    // no sale in 25 days (since 2026-11-17 12:00): Alpha M's last sale was 11-15
    const dead25 = await run({ list: 'dead', deadDays: 25 });
    expect(names(dead25)).toEqual(['Report Tee Delta S', 'Report Tee Alpha M']);
    expect(dead25.kpis.deadStock).toBe(2);
  });

  it('pages', async () => {
    const p2 = await run({ pageSize: 4, page: 2 });
    expect(p2.rows).toMatchObject({ total: 6, page: 2, totalPages: 2 });
    expect(p2.rows.items.map((x) => x.stock)).toEqual([14, 18]);
  });

  it('over HTTP with the same rules', async () => {
    const res = await get(`/admin/reports/inventory?${R}&list=out`);
    expect(res.status).toBe(200);
    expect(res.body.rows.items.map((x) => x.stock)).toEqual([0]);
    expect((await get(`/admin/reports/inventory?${R}&list=everything`)).status).toBe(400);
    expect((await get(`/admin/reports/inventory?${R}&deadDays=0`)).status).toBe(400);
  });
});

describe('customers', () => {
  it('new vs returning, repeat rate, account vs guest; a guest is one customer by phone', async () => {
    const { body } = await get(`/admin/reports/customers?${R}`);
    expect(body.kpis).toEqual({
      customers: 3, // alice, the 01722222222 guest (O4 + O5), carol
      newCustomers: 2, // guest (first counted order O4), carol
      returningCustomers: 1, // alice (O0 before the range)
      repeatCustomers: 2, // alice 2, guest 2
      repeatRate: 0.6667,
      accountCustomers: 2,
      guestCustomers: 1,
      accountOrders: 3,
      guestOrders: 2,
      spend: 9420,
    });
    expect(body.customers.items).toEqual([
      {
        key: 'email:alice@test.local', type: 'account', name: 'Alice A', email: 'alice@test.local',
        phone: '01711111111', region: 'Dhaka', orders: 2, spend: 4960,
        firstOrderAt: '2026-10-31 23:59', lastOrderAt: '2026-11-15 12:00', isNew: false,
      },
      {
        key: 'phone:01722222222', type: 'guest', name: 'Guest One', email: null,
        phone: '01722222222', region: 'Chattogram', orders: 2, spend: 3580,
        firstOrderAt: '2026-11-30 23:30', lastOrderAt: '2026-12-01 00:30', isNew: true,
      },
      {
        key: 'email:carol@test.local', type: 'account', name: 'Carol C', email: 'carol@test.local',
        phone: '01744444444', region: 'Dhaka', orders: 1, spend: 880,
        firstOrderAt: '2026-12-08 11:00', lastOrderAt: '2026-12-08 11:00', isNew: true,
      },
    ]);
    expect(body.byRegion).toEqual([
      { region: 'Dhaka', customers: 3, orders: 4, spend: 7440 },
      { region: 'Chattogram', customers: 1, orders: 1, spend: 1980 },
    ]);
    expect([body.moneyHidden, body.phonesMasked]).toEqual([false, false]);
  });

  it('without customers:contact phones are masked; without finance:view money is hidden and not ranked on', async () => {
    const { body } = await get(`/admin/reports/customers?${R}`, limitedToken);
    expect([body.moneyHidden, body.phonesMasked]).toEqual([true, true]);
    expect(body.kpis.spend).toBeNull();
    expect(body.byRegion.every((r) => r.spend === null)).toBe(true);
    const items = body.customers.items;
    expect(items.map((c) => c.phone)).toEqual(['017••••1111', '017••••2222', '017••••4444']); // by orders, then key
    expect(items.every((c) => c.spend === null)).toBe(true);
    expect(items.map((c) => c.key)).toEqual(['email:alice@test.local', 'phone:017••••2222', 'email:carol@test.local']);
    expect(JSON.stringify(body)).not.toContain('01722222222');
    expect(JSON.stringify(body)).not.toContain('1722-222222');
  });

  it('pages', async () => {
    const p = (await get(`/admin/reports/customers?${R}&pageSize=1&page=2`)).body.customers;
    expect(p).toMatchObject({ total: 3, page: 2, pageSize: 1, totalPages: 3 });
    expect(p.items.map((c) => c.key)).toEqual(['phone:01722222222']);
  });
});

describe('operations (Order insights)', () => {
  let body: any;
  beforeAll(async () => {
    body = await reports.operations(
      parseRange({ from: '2026-11-01', to: '2026-12-10' }),
      { finance: true, contact: false },
      { paging: { page: 1, pageSize: 25, offset: 0 }, stuckDays: 3 },
      FIXED_NOW,
    );
  });

  it('KPIs', () => {
    expect(body.kpis).toEqual({
      orders: 7,
      activeOrders: 5,
      deliveredOrders: 1,
      cancelledOrders: 1,
      returnedOrders: 1,
      cancelRate: 0.1429,
      returnRate: 0.1429,
      pickupOrders: 1,
      homeDeliveryOrders: 6,
    });
  });

  it('step times: only orders with both dates; a skipped step is not a zero; backwards pairs are counted apart', () => {
    const s = Object.fromEntries(body.steps.map((x) => [x.key, [x.orders, x.avgHours, x.medianHours, x.outOfOrder]]));
    expect(s).toEqual({
      received: [2, 3, 3, 1], // O1 2 h, O2 4 h; O4 backwards
      processed: [1, 3, 3, 0], // O1 only (O2 skipped "processed")
      readyToShip: [1, 6, 6, 0],
      droppedOff: [1, 6, 6, 0],
      out: [1, 16, 16, 0],
      delivered: [1, 6, 6, 0],
      placedToShipped: [2, 20.5, 20.5, 0], // O1 17 h, O6 24 h
      placedToDelivered: [1, 39, 39, 0],
    });
  });

  it('cancel / return reasons, grouped however they were typed', () => {
    expect(body.reasons).toEqual([
      { reason: 'Too big', requests: 2, approved: 1, rejected: 0, pending: 1, unitsRemoved: 1 },
      { reason: 'Wrong colour', requests: 1, approved: 0, rejected: 1, pending: 0, unitsRemoved: 0 },
    ]);
  });

  it('stuck orders: open, not handed to the courier, older than 3 days (as of now), oldest first', () => {
    expect(body.stuck.total).toBe(5);
    expect(body.stuck.items.map((x) => [x.orderId, x.placedAt, x.ageDays, x.lastStep, x.pickup, x.phone])).toEqual([
      [O.o0.id, '2026-10-31 23:59', 41, 'Placed', false, '017••••1111'],
      [O.o2.id, '2026-11-15 12:00', 27, 'Ready to ship', false, '017••••1111'],
      [O.o4.id, '2026-11-30 23:30', 11, 'Received', true, '+88••••2222'],
      [O.o5.id, '2026-12-01 00:30', 11, 'Placed', false, '017••••2222'],
      [O.o7.id, '2026-12-08 11:00', 4, 'Placed', false, '017••••4444'],
    ]);
  });

  it('over HTTP', async () => {
    const res = await get(`/admin/reports/operations?${R}&stuckDays=3&pageSize=2`);
    expect(res.status).toBe(200);
    expect(res.body.kpis.orders).toBe(7);
    expect(res.body.stuck.pageSize).toBe(2);
    expect(res.body.phonesMasked).toBe(false); // Owner
    expect((await get(`/admin/reports/operations?${R}&stuckDays=0`)).status).toBe(400);
  });
});
