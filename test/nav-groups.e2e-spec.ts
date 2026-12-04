/* Menu ELITE / REGULAR grouping, end to end, against a THROWAWAY Postgres
 * database.
 *
 * Boots the real app (real guards, real logins) and checks the two admin
 * endpoints that control the grouping:
 *   PUT /admin/update-sub-category-elite-split/:id  { isEnablePremium: bool }
 *   PUT /admin/update-product-type-elite/:id        { isPremium: bool }
 * - staff with catalog:manage (owner, content editor) can change them
 * - other staff, customers and anonymous callers cannot
 * - only real booleans are accepted; nothing else in the row changes
 * - the public menu endpoints return the new values
 *
 * Database: <DB_NAME from .env>_nav_groups_e2e (or NAV_GROUPS_E2E_DB_NAME).
 * Created if missing and WIPED at the start of every run. Refuses names that
 * don't end in _e2e / _test and non-local hosts (unless
 * NAV_GROUPS_E2E_ALLOW_REMOTE=1).
 *
 *   npm run test:nav-groups
 */
import 'reflect-metadata';
import { join } from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import * as bcrypt from 'bcrypt';
import * as dotenv from 'dotenv';
import { Client } from 'pg';
import * as request from 'supertest';
import { OWNER_ROLE_KEY } from 'src/Rbac/permissions';

jest.setTimeout(5 * 60 * 1000);

const envFile =
  dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB =
  process.env.NAV_GROUPS_E2E_DB_NAME || `${BASE_DB}_nav_groups_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB))
  throw new Error(`Refusing to run: "${TEST_DB}" must end in _e2e or _test`);
if (TEST_DB === BASE_DB)
  throw new Error('Refusing to run: test database equals the app database');
if (
  !['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST)) &&
  process.env.NAV_GROUPS_E2E_ALLOW_REMOTE !== '1'
) {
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
const PASSWORD = 'E2e-Nav-Groups-Pass-2026';

let app: INestApplication;
let ds: DataSource;
let http: any;
let ownerToken: string;
let editorToken: string;
let orderStaffToken: string;
let customerToken: string;

let categoryId: number;
let winterId: number; // sub-category
let otherSubId: number; // sub-category that must not be touched
let sweatpantId: number; // product type under winter
let poloId: number; // product type under winter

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

async function insertUser(
  email: string,
  role = 'customer',
  staffRoleId: number | null = null,
) {
  const hash = await bcrypt.hash(PASSWORD, await bcrypt.genSalt());
  await ds.query(
    `INSERT INTO users (name, email, password, role, "uniqueId", "staffRoleId", "staffActive")
     VALUES ($1, $2, $3, $4, $5, $6, true)`,
    [email.split('@')[0], email, hash, role, `e2e-${email}`, staffRoleId],
  );
}
async function signin(email: string) {
  const res = await request(http)
    .post('/api/admin/signin')
    .send({ email, password: PASSWORD });
  if (!res.body?.access_token)
    throw new Error(`signin ${email}: ${JSON.stringify(res.body)}`);
  return res.body.access_token as string;
}

const auth = (token?: string | null) =>
  token ? { Authorization: `Bearer ${token}` } : {};

const setSplit = (id: number | string, body: any, token: string | null = ownerToken) =>
  request(http)
    .put(`/api/admin/update-sub-category-elite-split/${id}`)
    .set(auth(token))
    .send(body);

const setElite = (id: number | string, body: any, token: string | null = ownerToken) =>
  request(http)
    .put(`/api/admin/update-product-type-elite/${id}`)
    .set(auth(token))
    .send(body);

async function subRow(id: number) {
  const [row] = await ds.query('SELECT * FROM "sub-category" WHERE id = $1', [id]);
  return row;
}
async function typeRow(id: number) {
  const [row] = await ds.query('SELECT * FROM "sub-sub-category" WHERE id = $1', [id]);
  return row;
}

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = moduleRef.createNestApplication({ logger: ['error', 'warn'] });
  app.setGlobalPrefix('api');
  await app.init();
  http = app.getHttpServer();
  ds = app.get(DataSource);
  const [{ current_database }] = await ds.query('SELECT current_database()');
  if (current_database !== TEST_DB)
    throw new Error(`Connected to ${current_database}, expected ${TEST_DB}`);

  const roles = await ds.query('SELECT id, key FROM roles WHERE key IS NOT NULL');
  const roleId = (key: string) => roles.find((r) => r.key === key).id;
  await insertUser('owner@nav.e2e', 'admin', roleId(OWNER_ROLE_KEY));
  await insertUser('editor@nav.e2e', 'admin', roleId('content_editor'));
  await insertUser('orders@nav.e2e', 'admin', roleId('order_staff'));
  await insertUser('customer@nav.e2e');
  ownerToken = await signin('owner@nav.e2e');
  editorToken = await signin('editor@nav.e2e');
  orderStaffToken = await signin('orders@nav.e2e');
  customerToken = await signin('customer@nav.e2e');

  [{ id: categoryId }] = await ds.query(
    `INSERT INTO category (name) VALUES ('Bigboss') RETURNING id`,
  );
  [{ id: winterId }] = await ds.query(
    `INSERT INTO "sub-category" (name, "categoryId") VALUES ('Winter', $1) RETURNING id`,
    [categoryId],
  );
  [{ id: otherSubId }] = await ds.query(
    `INSERT INTO "sub-category" (name, "categoryId") VALUES ('Summer', $1) RETURNING id`,
    [categoryId],
  );
  [{ id: sweatpantId }] = await ds.query(
    `INSERT INTO "sub-sub-category" (name, filename, "categoryId") VALUES ('Sweatpants', 'chart.png', $1) RETURNING id`,
    [winterId],
  );
  [{ id: poloId }] = await ds.query(
    `INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Full Sleeve Polo', $1) RETURNING id`,
    [winterId],
  );
});

afterAll(async () => {
  await app?.close();
});

describe('sub-category ELITE / REGULAR split', () => {
  it('starts off', async () => {
    expect((await subRow(winterId)).isEnablePremium).toBe(false);
  });

  it('owner can turn it on and off', async () => {
    const on = await setSplit(winterId, { isEnablePremium: true });
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ id: winterId, isEnablePremium: true });
    expect((await subRow(winterId)).isEnablePremium).toBe(true);

    const off = await setSplit(winterId, { isEnablePremium: false });
    expect(off.status).toBe(200);
    expect((await subRow(winterId)).isEnablePremium).toBe(false);
  });

  it('content editor can change it', async () => {
    const res = await setSplit(winterId, { isEnablePremium: true }, editorToken);
    expect(res.status).toBe(200);
    expect((await subRow(winterId)).isEnablePremium).toBe(true);
  });

  it('the public menu endpoint returns it', async () => {
    const res = await request(http).get(`/api/admin/view-product-sub-category/${categoryId}`);
    expect(res.status).toBe(200);
    const winter = res.body.find((s) => s.id === winterId);
    const summer = res.body.find((s) => s.id === otherSubId);
    expect(winter.isEnablePremium).toBe(true);
    expect(summer.isEnablePremium).toBe(false);
  });

  it('staff without catalog:manage, customers and anonymous callers are refused', async () => {
    expect((await setSplit(winterId, { isEnablePremium: false }, orderStaffToken)).status).toBe(403);
    expect((await setSplit(winterId, { isEnablePremium: false }, customerToken)).status).toBe(403);
    expect((await setSplit(winterId, { isEnablePremium: false }, null)).status).toBe(401);
    expect((await subRow(winterId)).isEnablePremium).toBe(true);
  });

  it.each([
    [{}],
    [{ isEnablePremium: 'true' }],
    [{ isEnablePremium: 1 }],
    [{ isEnablePremium: null }],
    [{ isEnablePremium: [] }],
  ])('refuses non-boolean body %j with 400', async (body) => {
    const res = await setSplit(winterId, body);
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/true or false/);
    expect((await subRow(winterId)).isEnablePremium).toBe(true);
  });

  it('unknown id is 404, non-numeric id is 400', async () => {
    expect((await setSplit(999999, { isEnablePremium: true })).status).toBe(404);
    expect((await setSplit('abc', { isEnablePremium: true })).status).toBe(400);
  });

  it('changes nothing else on the row, and no other row', async () => {
    const before = await subRow(winterId);
    const otherBefore = await subRow(otherSubId);
    await setSplit(winterId, { isEnablePremium: false, name: 'Hacked', isDisabled: true, id: 5 });
    const after = await subRow(winterId);
    expect(after).toEqual({ ...before, isEnablePremium: false });
    expect(await subRow(otherSubId)).toEqual(otherBefore);
    await setSplit(winterId, { isEnablePremium: true });
  });
});

describe('product type ELITE / REGULAR', () => {
  it('starts as REGULAR', async () => {
    expect((await typeRow(sweatpantId)).isPremium).toBe(false);
  });

  it('owner can move it to ELITE and back', async () => {
    const on = await setElite(sweatpantId, { isPremium: true });
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ id: sweatpantId, isPremium: true });
    expect((await typeRow(sweatpantId)).isPremium).toBe(true);

    const off = await setElite(sweatpantId, { isPremium: false });
    expect(off.status).toBe(200);
    expect((await typeRow(sweatpantId)).isPremium).toBe(false);
  });

  it('content editor can change it', async () => {
    const res = await setElite(sweatpantId, { isPremium: true }, editorToken);
    expect(res.status).toBe(200);
    expect((await typeRow(sweatpantId)).isPremium).toBe(true);
  });

  it('the public menu endpoint returns it', async () => {
    const res = await request(http).get(`/api/admin/view-product-sub-sub-category/${winterId}`);
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.map((t) => [t.name, t.isPremium]));
    expect(byName).toEqual({ Sweatpants: true, 'Full Sleeve Polo': false });
  });

  it('staff without catalog:manage, customers and anonymous callers are refused', async () => {
    expect((await setElite(sweatpantId, { isPremium: false }, orderStaffToken)).status).toBe(403);
    expect((await setElite(sweatpantId, { isPremium: false }, customerToken)).status).toBe(403);
    expect((await setElite(sweatpantId, { isPremium: false }, null)).status).toBe(401);
    expect((await typeRow(sweatpantId)).isPremium).toBe(true);
  });

  it.each([
    [{}],
    [{ isPremium: 'false' }],
    [{ isPremium: 0 }],
    [{ isPremium: null }],
    [{ isPremium: {} }],
  ])('refuses non-boolean body %j with 400', async (body) => {
    const res = await setElite(sweatpantId, body);
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/true or false/);
    expect((await typeRow(sweatpantId)).isPremium).toBe(true);
  });

  it('unknown id is 404, non-numeric id is 400', async () => {
    expect((await setElite(999999, { isPremium: true })).status).toBe(404);
    expect((await setElite('abc', { isPremium: true })).status).toBe(400);
  });

  it('changes nothing else on the row (name, size chart), and no other row', async () => {
    const before = await typeRow(sweatpantId);
    const poloBefore = await typeRow(poloId);
    await setElite(sweatpantId, { isPremium: false, name: 'Hacked', filename: 'x.png', isDisabled: true });
    expect(await typeRow(sweatpantId)).toEqual({ ...before, isPremium: false });
    expect(await typeRow(poloId)).toEqual(poloBefore);
  });
});
