/* Site menu (docs/MENU.md), end to end, against a THROWAWAY Postgres
 * database.
 *
 * Boots the real app (real guards, real logins) and checks:
 * - the one-time migration turns the old hard-coded menu (gender series,
 *   Little Star names, Elite/Regular switch, "Printed" names, "Customize")
 *   into groups, names, slugs and labels; running it again changes nothing
 * - GET /admin/menu (public): one tree, hidden/disabled things left out,
 *   types under their labels
 * - groups, series menu fields, menu order, labels, type labels and moves:
 *   who may change them, what is refused, what is stored
 * - the old catalog endpoints this replaced or tightened
 *
 * Database: <DB_NAME from .env>_menu_e2e (or MENU_E2E_DB_NAME). Created if
 * missing and WIPED at the start of every run. Refuses names that don't end
 * in _e2e / _test and non-local hosts (unless MENU_E2E_ALLOW_REMOTE=1).
 *
 *   npm run test:menu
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
import { MenuMigration } from 'src/Admin/menu/menu-migration';

jest.setTimeout(5 * 60 * 1000);

const envFile = dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.MENU_E2E_DB_NAME || `${BASE_DB}_menu_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB)) throw new Error(`Refusing to run: "${TEST_DB}" must end in _e2e or _test`);
if (TEST_DB === BASE_DB) throw new Error('Refusing to run: test database equals the app database');
if (!['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST)) && process.env.MENU_E2E_ALLOW_REMOTE !== '1') {
  throw new Error(`Refusing to run against non-local DB host "${DB_HOST}"`);
}
process.env.DB_NAME = TEST_DB; // before AppModule is imported

const pgConfig = (database: string) => ({ host: DB_HOST, port: DB_PORT, user: DB_USERNAME, password: DB_PASSWORD, database });
const PASSWORD = 'E2e-Menu-Pass-2026';

let app: INestApplication;
let ds: DataSource;
let http: any;
let ownerToken: string;
let editorToken: string;
let orderStaffToken: string;
let customerToken: string;

// legacy catalog (ids filled in beforeAll)
const S: Record<string, number> = {}; // series
const C: Record<string, number> = {}; // categories (sub-category)
const T: Record<string, number> = {}; // product types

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

async function insertUser(email: string, role = 'customer', staffRoleId: number | null = null) {
  const hash = await bcrypt.hash(PASSWORD, await bcrypt.genSalt());
  await ds.query(
    `INSERT INTO users (name, email, password, role, "uniqueId", "staffRoleId", "staffActive")
     VALUES ($1, $2, $3, $4, $5, $6, true)`,
    [email.split('@')[0], email, hash, role, `e2e-${email}`, staffRoleId],
  );
}
async function signin(email: string) {
  const res = await request(http).post('/api/admin/signin').send({ email, password: PASSWORD });
  if (!res.body?.access_token) throw new Error(`signin ${email}: ${JSON.stringify(res.body)}`);
  return res.body.access_token as string;
}
const auth = (token?: string | null) => (token ? { Authorization: `Bearer ${token}` } : {});
const put = (url: string, body: any, token: string | null = ownerToken) =>
  request(http).put(`/api${url}`).set(auth(token)).send(body);
const post = (url: string, body: any, token: string | null = ownerToken) =>
  request(http).post(`/api${url}`).set(auth(token)).send(body);
const del = (url: string, token: string | null = ownerToken) => request(http).delete(`/api${url}`).set(auth(token));
const menu = async () => (await request(http).get('/api/admin/menu')).body.entries as any[];
const manage = async () => (await request(http).get('/api/admin/menu/manage').set(auth(ownerToken))).body;
const one = async (sql: string, params: any[] = []) => (await ds.query(sql, params))[0];
const allSeries = (entries: any[]) => entries.flatMap((e) => (e.kind === 'group' ? e.series : [e]));
const seriesIn = (entries: any[], id: number) => allSeries(entries).find((s) => s.id === id);
const sectionsOf = async (seriesId: number, categoryId: number) =>
  seriesIn(await menu(), seriesId).categories.find((c) => c.id === categoryId).sections;

async function addSeries(key: string, name: string, serial: number, gv = false, men = true, women = true) {
  [{ id: S[key] }] = await ds.query(
    `INSERT INTO category (name, serial, "isGenderVaried", "isForMen", "isForWomen") VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [name, serial, gv, men, women],
  );
}
async function addCategory(key: string, name: string, series: string, split = false, disabled = false) {
  [{ id: C[key] }] = await ds.query(
    `INSERT INTO "sub-category" (name, "categoryId", "isEnablePremium", "isDisabled") VALUES ($1, $2, $3, $4) RETURNING id`,
    [name, S[series], split, disabled],
  );
}
async function addType(key: string, name: string, category: string, premium = false) {
  [{ id: T[key] }] = await ds.query(
    `INSERT INTO "sub-sub-category" (name, "categoryId", "isPremium") VALUES ($1, $2, $3) RETURNING id`,
    [name, C[category], premium],
  );
}

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ logger: ['error'] });
  app.setGlobalPrefix('api');
  await app.init();
  http = app.getHttpServer();
  ds = app.get(DataSource);
  const [{ current_database }] = await ds.query('SELECT current_database()');
  if (current_database !== TEST_DB) throw new Error(`Connected to ${current_database}, expected ${TEST_DB}`);

  const roles = await ds.query('SELECT id, key FROM roles WHERE key IS NOT NULL');
  const roleId = (key: string) => roles.find((r) => r.key === key).id;
  await insertUser('owner@menu.e2e', 'admin', roleId(OWNER_ROLE_KEY));
  await insertUser('editor@menu.e2e', 'admin', roleId('content_editor'));
  await insertUser('orders@menu.e2e', 'admin', roleId('order_staff'));
  await insertUser('customer@menu.e2e');
  ownerToken = await signin('owner@menu.e2e');
  editorToken = await signin('editor@menu.e2e');
  orderStaffToken = await signin('orders@menu.e2e');
  customerToken = await signin('customer@menu.e2e');

  // The shop's catalogue as it was before the menu moved into data.
  await addSeries('winter26', 'Winter 26', 1);
  await addSeries('couples', 'Couples', 2);
  await addSeries('customize', 'Customize', 3);
  await addSeries('kidsMen', 'Tahams Little Star', 4, true, true, false);
  await addSeries('toddlerMen', 'Toddler', 5, true, true, false);
  await addSeries('adultsMen', 'Adults', 6, true, true, false);
  await addSeries('toddlerWomen', 'Toddler', 7, true, false, true);
  await addSeries('kidsWomen', 'Tahams Little Star', 8, true, false, true);
  await addSeries('adultsWomen', 'Adults', 9, true, false, true);
  await addCategory('winterMen', 'Winter', 'adultsMen', true);
  await addCategory('summerMen', 'Summer', 'adultsMen');
  await addCategory('hiddenCat', 'Old stuff', 'adultsMen', false, true);
  await addCategory('summerWomen', 'Summer', 'adultsWomen');
  await addCategory('clothing', 'Clothing', 'couples');
  await addCategory('others', 'Others', 'couples');
  await addCategory('customClothing', 'Others', 'customize');
  await addCategory('kidsSummer', 'Summer', 'kidsMen');
  await addType('hoodie', 'Kangaroo Pocket Hoodie', 'winterMen', true);
  await addType('sweat', 'Sweatshirt', 'winterMen', true);
  await addType('polo', 'Full Sleeve Polo', 'winterMen');
  await addType('henley', 'Henley', 'winterMen');
  await addType('half', 'Half Sleeve', 'summerMen');
  await addType('printed', 'Half Sleeve Printed', 'summerMen');
  await addType('drop', 'Drop Shoulder', 'summerMen');
  await addType('womenHalf', 'Half Sleeve', 'summerWomen');
  await addType('mug', 'Mug', 'others');
  await addType('bottle', 'Water Bottle', 'others');
  await addType('tee', 'T-shirt', 'clothing');
  await addType('kidsHalf', 'Half Sleeve', 'kidsSummer');
  await addType('oldThing', 'Gone', 'hiddenCat');

  // The app already ran the migration on the empty database at boot: run
  // it again on this catalogue.
  await ds.query('DELETE FROM nav_menu_migration');
  await app.get(MenuMigration).run();
});

afterAll(async () => {
  await app?.close();
});

describe('one-time migration', () => {
  it('makes the groups, in the old menu order, before the other series', async () => {
    const groups = await ds.query('SELECT name, slug, aliases, serial FROM nav_group ORDER BY serial');
    expect(groups).toEqual([
      { name: 'Men', slug: 'men', aliases: [], serial: 1 },
      { name: 'Lumina by Tahams', slug: 'lumina-by-tahams', aliases: ['women'], serial: 2 },
      { name: 'Tahams Little Star', slug: 'tahams-little-star', aliases: [], serial: 3 },
    ]);
    const top = (await ds.query(`SELECT name, serial FROM category WHERE "navGroupId" IS NULL ORDER BY serial`)).map(
      (r) => [r.name, r.serial],
    );
    expect(top).toEqual([
      ['Winter 26', 4],
      ['Couples', 5],
      ['Customize', 6],
    ]);
  });

  it('kids series get their menu names; old links are kept', async () => {
    const row = (key: string) =>
      one(`SELECT c.name, c.slug, c.aliases, c.serial, g.name AS "group" FROM category c
             LEFT JOIN nav_group g ON g.id = c."navGroupId" WHERE c.id = $1`, [S[key]]);
    expect(await row('kidsMen')).toEqual({
      name: 'Kids - Boys', slug: 'kids-boys', aliases: ['men-tahams-little-star', 'tahams-little-star'], serial: 1, group: 'Tahams Little Star',
    });
    expect(await row('kidsWomen')).toMatchObject({ name: 'Kids - Girls', slug: 'kids-girls', serial: 2 });
    expect(await row('toddlerMen')).toEqual({
      name: 'Toddler - Boys', slug: 'toddler-boys', aliases: ['men-toddler', 'toddler'], serial: 3, group: 'Tahams Little Star',
    });
    expect(await row('toddlerWomen')).toMatchObject({ name: 'Toddler - Girls', aliases: ['women-toddler', 'toddler'], serial: 4 });
    expect(await row('adultsMen')).toMatchObject({ name: 'Adults', slug: 'men-adults', aliases: [], group: 'Men' });
    expect(await row('adultsWomen')).toMatchObject({ name: 'Adults', slug: 'women-adults', group: 'Lumina by Tahams' });
    expect(await row('winter26')).toMatchObject({ slug: 'winter-26', group: null });
  });

  it('Customize is hidden from the menu', async () => {
    expect((await one('SELECT "hideInMenu" FROM category WHERE id = $1', [S.customize])).hideInMenu).toBe(true);
    expect((await one('SELECT count(*)::int AS n FROM category WHERE "hideInMenu"')).n).toBe(1);
  });

  it('Elite / Regular becomes labels (Regular the default), "Printed" types get a Printed label', async () => {
    const labels = async (key: string) =>
      (await ds.query(`SELECT name, "isDefault", "sortOrder" FROM nav_label WHERE "subCategoryId" = $1 ORDER BY "sortOrder"`, [C[key]])).map(
        (l) => `${l.name}${l.isDefault ? '*' : ''}`,
      );
    expect(await labels('winterMen')).toEqual(['Elite', 'Regular*']);
    expect(await labels('summerMen')).toEqual(['Regular*', 'Printed']);
    expect(await labels('summerWomen')).toEqual([]);
    expect(await labels('clothing')).toEqual([]);
    expect(await sectionsOf(S.adultsMen, C.winterMen)).toEqual([
      { label: 'Elite', types: [{ id: T.hoodie, name: 'Kangaroo Pocket Hoodie' }, { id: T.sweat, name: 'Sweatshirt' }] },
      { label: 'Regular', types: [{ id: T.polo, name: 'Full Sleeve Polo' }, { id: T.henley, name: 'Henley' }] },
    ]);
    expect(await sectionsOf(S.adultsMen, C.summerMen)).toEqual([
      { label: 'Regular', types: [{ id: T.drop, name: 'Drop Shoulder' }, { id: T.half, name: 'Half Sleeve' }] },
      { label: 'Printed', types: [{ id: T.printed, name: 'Half Sleeve Printed' }] },
    ]);
  });

  it('running it again changes nothing', async () => {
    const snapshot = async () => ({
      groups: await ds.query('SELECT * FROM nav_group ORDER BY id'),
      labels: await ds.query('SELECT * FROM nav_label ORDER BY id'),
      series: await ds.query('SELECT id, name, slug, aliases, serial, "navGroupId", "hideInMenu" FROM category ORDER BY id'),
      types: await ds.query('SELECT id, "navLabelId" FROM "sub-sub-category" ORDER BY id'),
    });
    const before = await snapshot();
    await app.get(MenuMigration).run();
    expect(await snapshot()).toEqual(before);
  });

  it('a series added without a slug gets one at the next run', async () => {
    const [{ id }] = await ds.query(`INSERT INTO category (name, serial) VALUES ('Winter 26', 99) RETURNING id`);
    await app.get(MenuMigration).run();
    expect((await one('SELECT slug FROM category WHERE id = $1', [id])).slug).toBe('winter-26-2');
    await ds.query('DELETE FROM category WHERE id = $1', [id]);
  });
});

describe('GET /admin/menu (storefront)', () => {
  it('is public and lists groups and series in order', async () => {
    const res = await request(http).get('/api/admin/menu');
    expect(res.status).toBe(200);
    expect(res.body.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      'group:Men',
      'group:Lumina by Tahams',
      'group:Tahams Little Star',
      'series:Winter 26',
      'series:Couples',
    ]);
    expect(res.body.entries[2].series.map((s) => s.name)).toEqual(['Kids - Boys', 'Kids - Girls', 'Toddler - Boys', 'Toddler - Girls']);
  });

  it('leaves out hidden series and disabled categories', async () => {
    const entries = await menu();
    expect(seriesIn(entries, S.customize)).toBeUndefined();
    expect(seriesIn(entries, S.adultsMen).categories.map((c) => c.name)).toEqual(['Winter', 'Summer']);
  });

  it('carries only what the menu needs', async () => {
    const s = seriesIn(await menu(), S.adultsMen);
    expect(Object.keys(s).sort()).toEqual(['categories', 'filename', 'id', 'name', 'slug']);
  });
});

describe('who may change the menu', () => {
  it('manage view: catalog staff only', async () => {
    expect((await request(http).get('/api/admin/menu/manage').set(auth(editorToken))).status).toBe(200);
    expect((await request(http).get('/api/admin/menu/manage').set(auth(orderStaffToken))).status).toBe(403);
    expect((await request(http).get('/api/admin/menu/manage').set(auth(customerToken))).status).toBe(403);
    expect((await request(http).get('/api/admin/menu/manage')).status).toBe(401);
  });

  it.each([
    ['POST', '/admin/menu/groups', { name: 'X' }],
    ['PUT', '/admin/menu/order', { top: [], groups: [] }],
    ['PUT', '/admin/menu/series/1', { hideInMenu: true }],
    ['PUT', '/admin/menu/labels/1/default', {}],
    ['PUT', '/admin/menu/types/1/category', { categoryId: 1 }],
  ])('%s %s refused for order staff, customers, anonymous', async (method, url, body) => {
    for (const [token, status] of [
      [orderStaffToken, 403],
      [customerToken, 403],
      [null, 401],
    ] as const) {
      const req = method === 'POST' ? post(url, body, token) : put(url, body, token);
      expect((await req).status).toBe(status);
    }
  });
});

describe('groups', () => {
  let groupId: number;

  it('add: name checked, slug made, last in the top row', async () => {
    expect((await post('/admin/menu/groups', { name: '   ' })).status).toBe(400);
    expect((await post('/admin/menu/groups', { name: 'x'.repeat(41) })).status).toBe(400);
    expect((await post('/admin/menu/groups', { name: 'Al Jamea', serial: 1 })).status).toBe(400); // unknown field
    const res = await post('/admin/menu/groups', { name: ' Al   Jamea ' }, editorToken);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Al Jamea', slug: 'al-jamea', serial: 7, hideInMenu: false, seriesCount: 0 });
    groupId = res.body.id;
    expect((await post('/admin/menu/groups', { name: 'al jamea' })).status).toBe(409);
    expect((await post('/admin/menu/groups', { name: 'MEN' })).status).toBe(409);
  });

  it("a group's slug never clashes with a series slug", async () => {
    const res = await post('/admin/menu/groups', { name: 'Winter 26' });
    expect(res.status).toBe(201);
    expect(res.body.slug).toBe('winter-26-2');
    expect((await del(`/admin/menu/groups/${res.body.id}`)).status).toBe(200);
  });

  it('rename: slug follows, old slug kept', async () => {
    const res = await put(`/admin/menu/groups/${groupId}`, { name: 'Al Jamea Collection' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ slug: 'al-jamea-collection', aliases: ['al-jamea'] });
    expect((await put(`/admin/menu/groups/${groupId}`, { hideInMenu: 'yes' })).status).toBe(400);
    expect((await put(`/admin/menu/groups/999999`, { name: 'Nope' })).status).toBe(404);
  });

  it('series into the group; hidden group hides it; delete refused until empty', async () => {
    expect((await put(`/admin/menu/series/${S.couples}`, { navGroupId: groupId })).status).toBe(200);
    let entries = await menu();
    expect(entries.find((e) => e.id === groupId).series.map((s) => s.name)).toEqual(['Couples']);
    expect(entries.some((e) => e.kind === 'series' && e.id === S.couples)).toBe(false);

    await put(`/admin/menu/groups/${groupId}`, { hideInMenu: true });
    entries = await menu();
    expect(entries.some((e) => e.id === groupId && e.kind === 'group')).toBe(false);
    expect(seriesIn(entries, S.couples)).toBeUndefined();
    await put(`/admin/menu/groups/${groupId}`, { hideInMenu: false });

    const refused = await del(`/admin/menu/groups/${groupId}`);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/still has 1 series/);
    expect((await del(`/admin/menu/groups/${groupId}`, editorToken)).status).toBe(403); // no catalog:delete

    await put(`/admin/menu/series/${S.couples}`, { navGroupId: null });
    expect((await one('SELECT "navGroupId", serial FROM category WHERE id = $1', [S.couples]))).toEqual({ navGroupId: null, serial: 8 });
    expect((await del(`/admin/menu/groups/${groupId}`)).status).toBe(200);
  });
});

describe('series', () => {
  it('rename: slug follows the name, old one kept; picture must be a web link', async () => {
    const res = await put(`/admin/menu/series/${S.winter26}`, { name: 'Winter 27' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'Winter 27', slug: 'winter-27' });
    expect((await one('SELECT aliases FROM category WHERE id = $1', [S.winter26])).aliases).toEqual(['winter-26']);
    await put(`/admin/menu/series/${S.winter26}`, { name: 'Winter 26' });
    expect(await one('SELECT slug, aliases FROM category WHERE id = $1', [S.winter26])).toEqual({ slug: 'winter-26', aliases: ['winter-27'] });

    expect((await put(`/admin/menu/series/${S.winter26}`, { filename: 'javascript:alert(1)' })).status).toBe(400);
    expect((await put(`/admin/menu/series/${S.winter26}`, { filename: 'https://img.example/w.jpg' })).status).toBe(200);
    expect((await put(`/admin/menu/series/${S.winter26}`, { navGroupId: 999999 })).status).toBe(404);
    expect((await put(`/admin/menu/series/${S.winter26}`, { navGroupId: '1' })).status).toBe(400);
    expect((await put(`/admin/menu/series/${S.winter26}`, { isGenderVaried: true })).status).toBe(400);
  });

  it('a renamed series whose name is taken gets its group in front', async () => {
    const res = await put(`/admin/menu/series/${S.adultsWomen}`, { name: 'Winter 26' });
    expect(res.body.slug).toBe('lumina-by-tahams-winter-26');
    await put(`/admin/menu/series/${S.adultsWomen}`, { name: 'Adults' });
    expect((await one('SELECT slug FROM category WHERE id = $1', [S.adultsWomen])).slug).toBe('adults');
  });

  it('old PUT /admin/updateCategory only renames / changes the picture', async () => {
    const before = await one('SELECT "navGroupId", "hideInMenu", "isGenderVaried", serial FROM category WHERE id = $1', [S.adultsMen]);
    const res = await put(`/admin/updateCategory/${S.adultsMen}`, { name: 'Adults', navGroupId: null, hideInMenu: true, isGenderVaried: false, serial: 1 });
    expect(res.status).toBe(200);
    expect(await one('SELECT "navGroupId", "hideInMenu", "isGenderVaried", serial FROM category WHERE id = $1', [S.adultsMen])).toEqual(before);
  });

  it('old POST /admin/add-category makes a series with a slug, last in the menu', async () => {
    const res = await post('/admin/add-category', { name: 'Al Jamea', isGenderVaried: true });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Al Jamea', slug: 'al-jamea', isGenderVaried: false });
    const entries = await menu();
    expect(entries[entries.length - 1]).toMatchObject({ kind: 'series', name: 'Al Jamea' });
    await ds.query('DELETE FROM category WHERE id = $1', [res.body.id]);
  });

  it('old POST /admin/add-subCategory picks the series by id (two are called "Adults")', async () => {
    const res = await post('/admin/add-subCategory', { name: 'Pant', categoryId: S.adultsWomen });
    expect(res.status).toBe(201);
    expect((await one('SELECT "categoryId" FROM "sub-category" WHERE id = $1', [res.body.id])).categoryId).toBe(S.adultsWomen);
    await ds.query('DELETE FROM "sub-category" WHERE id = $1', [res.body.id]);
  });
});

describe('menu order', () => {
  it('saves a full order; refuses a stale one', async () => {
    const m = await manage();
    const g = (name: string) => m.groups.find((x) => x.name === name).id;
    const top = [
      { type: 'series', id: S.winter26 },
      { type: 'group', id: g('Lumina by Tahams') },
      { type: 'group', id: g('Men') },
      { type: 'group', id: g('Tahams Little Star') },
      { type: 'series', id: S.couples },
      { type: 'series', id: S.customize },
    ];
    const groups = [
      { id: g('Tahams Little Star'), series: [S.toddlerWomen, S.toddlerMen, S.kidsWomen, S.kidsMen] },
      { id: g('Men'), series: [S.adultsMen] },
      { id: g('Lumina by Tahams'), series: [S.adultsWomen] },
    ];
    expect((await put('/admin/menu/order', { top: top.slice(1), groups })).status).toBe(409);
    expect((await put('/admin/menu/order', { top, groups: groups.slice(1) })).status).toBe(409);
    expect((await put('/admin/menu/order', { top: [...top, top[0]], groups })).status).toBe(409);
    expect((await put('/admin/menu/order', { top: 'x', groups })).status).toBe(400);
    expect((await put('/admin/menu/order', { top, groups })).status).toBe(200);
    const entries = await menu();
    expect(entries.map((e) => e.name)).toEqual(['Winter 26', 'Lumina by Tahams', 'Men', 'Tahams Little Star', 'Couples']);
    expect(entries[3].series.map((s) => s.name)).toEqual(['Toddler - Girls', 'Toddler - Boys', 'Kids - Girls', 'Kids - Boys']);
  });
});

describe('labels', () => {
  let mugs: number;
  let bottles: number;

  it('first label is the default; names unique per category', async () => {
    const a = await post(`/admin/menu/categories/${C.others}/labels`, { name: 'Mugs' }, editorToken);
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ name: 'Mugs', isDefault: true, sortOrder: 0 });
    mugs = a.body.id;
    const b = await post(`/admin/menu/categories/${C.others}/labels`, { name: 'Bottles' });
    expect(b.body).toMatchObject({ isDefault: false, sortOrder: 1 });
    bottles = b.body.id;
    expect((await post(`/admin/menu/categories/${C.others}/labels`, { name: ' MUGS ' })).status).toBe(409);
    expect((await post(`/admin/menu/categories/${C.clothing}/labels`, { name: 'Mugs' })).status).toBe(201); // another category
    expect((await post(`/admin/menu/categories/999999/labels`, { name: 'X' })).status).toBe(404);
    expect(await sectionsOf(S.couples, C.others)).toEqual([
      { label: 'Mugs', types: [{ id: T.mug, name: 'Mug' }, { id: T.bottle, name: 'Water Bottle' }] },
    ]);
  });

  it('a type goes under the label chosen for it; another category\'s label is refused', async () => {
    expect((await put(`/admin/menu/types/${T.bottle}/label`, { labelId: bottles })).status).toBe(200);
    expect(await sectionsOf(S.couples, C.others)).toEqual([
      { label: 'Mugs', types: [{ id: T.mug, name: 'Mug' }] },
      { label: 'Bottles', types: [{ id: T.bottle, name: 'Water Bottle' }] },
    ]);
    const elite = (await one(`SELECT id FROM nav_label WHERE "subCategoryId" = $1 AND name = 'Elite'`, [C.winterMen])).id;
    expect((await put(`/admin/menu/types/${T.bottle}/label`, { labelId: elite })).status).toBe(400);
    expect((await put(`/admin/menu/types/${T.bottle}/label`, { labelId: 'x' })).status).toBe(400);
    expect((await put(`/admin/menu/types/${T.bottle}/label`, { label: bottles })).status).toBe(400); // unknown field
  });

  it('reorder, rename, make default', async () => {
    expect((await put(`/admin/menu/categories/${C.others}/label-order`, { ids: [bottles] })).status).toBe(409);
    expect((await put(`/admin/menu/categories/${C.others}/label-order`, { ids: [bottles, mugs] })).status).toBe(200);
    expect((await put(`/admin/menu/labels/${bottles}`, { name: 'Drinkware' })).status).toBe(200);
    expect((await put(`/admin/menu/labels/${bottles}`, { name: 'mugs' })).status).toBe(409);
    expect((await put(`/admin/menu/labels/${bottles}/default`, {})).status).toBe(200);
    expect(await ds.query(`SELECT name, "isDefault" FROM nav_label WHERE "subCategoryId" = $1 ORDER BY "sortOrder"`, [C.others])).toEqual([
      { name: 'Drinkware', isDefault: true },
      { name: 'Mugs', isDefault: false },
    ]);
  });

  it("the default can't go while others exist; deleting moves its types to the default", async () => {
    const refused = await del(`/admin/menu/labels/${bottles}`);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/default label/);
    const res = await del(`/admin/menu/labels/${mugs}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ typesMoved: 0, movedTo: 'Drinkware' });
    expect(await sectionsOf(S.couples, C.others)).toEqual([
      { label: 'Drinkware', types: [{ id: T.mug, name: 'Mug' }, { id: T.bottle, name: 'Water Bottle' }] },
    ]);
    expect((await del(`/admin/menu/labels/${bottles}`)).status).toBe(200);
    expect(await sectionsOf(S.couples, C.others)).toEqual([
      { label: null, types: [{ id: T.mug, name: 'Mug' }, { id: T.bottle, name: 'Water Bottle' }] },
    ]);
    expect((await one('SELECT "navLabelId" FROM "sub-sub-category" WHERE id = $1', [T.bottle])).navLabelId).toBeNull();
  });

  it('the old Elite endpoints are gone', async () => {
    expect((await put(`/admin/update-sub-category-elite-split/${C.winterMen}`, { isEnablePremium: true })).status).toBe(404);
    expect((await put(`/admin/update-product-type-elite/${T.polo}`, { isPremium: true })).status).toBe(404);
  });
});

describe('moves', () => {
  it('a product type to another category: its label is cleared', async () => {
    const res = await put(`/admin/menu/types/${T.hoodie}/category`, { categoryId: C.summerMen });
    expect(res.status).toBe(200);
    expect(await one('SELECT "categoryId", "navLabelId" FROM "sub-sub-category" WHERE id = $1', [T.hoodie])).toEqual({
      categoryId: C.summerMen,
      navLabelId: null,
    });
    const regular = (await sectionsOf(S.adultsMen, C.summerMen)).find((s) => s.label === 'Regular');
    expect(regular.types.map((t) => t.id)).toContain(T.hoodie);
    // same name already there
    const clash = await put(`/admin/menu/types/${T.womenHalf}/category`, { categoryId: C.summerMen });
    expect(clash.status).toBe(409);
    expect(clash.body.message).toMatch(/already has a product type called "Half Sleeve"/);
    expect((await put(`/admin/menu/types/${T.hoodie}/category`, { categoryId: 999999 })).status).toBe(404);
    await put(`/admin/menu/types/${T.hoodie}/category`, { categoryId: C.winterMen });
  });

  it('a category to another series, with its labels', async () => {
    const res = await put(`/admin/menu/categories/${C.summerMen}/series`, { seriesId: S.winter26 });
    expect(res.status).toBe(200);
    expect(seriesIn(await menu(), S.winter26).categories.find((c) => c.id === C.summerMen).sections[0].label).toBe('Regular');
    // Couples already has an "Others"
    expect((await put(`/admin/menu/categories/${C.customClothing}/series`, { seriesId: S.couples })).status).toBe(409);
    await put(`/admin/menu/categories/${C.summerMen}/series`, { seriesId: S.adultsMen });
  });

  it('old PUT /admin/updateSubCategory only renames', async () => {
    expect((await put(`/admin/updateSubCategory/${C.others}`, { name: 'Other gifts', categoryId: S.winter26 })).status).toBe(200);
    expect(await one('SELECT name, "categoryId" FROM "sub-category" WHERE id = $1', [C.others])).toEqual({
      name: 'Other gifts',
      categoryId: S.couples,
    });
  });
});

describe('photo badge: one-time fill for existing products (src/Admin/age-badge)', () => {
  it('Kids / Toddler from the product types\' names; both -> Kids (reported); a set badge is kept; runs once', async () => {
    // by now the kids series are "Kids - Boys" etc.; add a toddler category
    const [{ id: toddlerCat }] = await ds.query(
      `INSERT INTO "sub-category" (name, "categoryId") VALUES ('Summer', $1) RETURNING id`,
      [S.toddlerMen],
    );
    const [{ id: romper }] = await ds.query(
      `INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Romper', $1) RETURNING id`,
      [toddlerCat],
    );
    const [{ id: sizeId }] = await ds.query(`INSERT INTO size (name) VALUES ('Badge S') RETURNING id`);
    let n = 0;
    const product = async (typeIds: number[], badge: string | null = null) => {
      n += 1;
      const [{ id }] = await ds.query(
        `INSERT INTO product (name, "serialNo", description, "productId", "ageBadge") VALUES ($1, $1, 'e2e', $1, $2) RETURNING id`,
        [`badge-${n}`, badge],
      );
      for (const t of typeIds) {
        await ds.query(`INSERT INTO product_size_category ("productId", "categoryId", "sizeId") VALUES ($1, $2, $3)`, [id, t, sizeId]);
      }
      return id as number;
    };
    const kids = await product([T.kidsHalf]); // series "Kids - Boys"
    const toddler = await product([romper]); // series "Toddler - Boys"
    const both = await product([T.kidsHalf, romper]);
    const adult = await product([T.half, T.polo]);
    const none = await product([]);
    const kept = await product([T.kidsHalf], 'toddler'); // already chosen by an admin
    const { AgeBadgeMigration } = await import('src/Admin/age-badge/age-badge');
    const migration = app.get(AgeBadgeMigration);

    await ds.query(`DELETE FROM nav_menu_migration WHERE name = 'age-badge-v1'`);
    const result = await migration.run();
    expect(result).toEqual({ kids: 2, toddler: 1, both: [both] });
    const badges = async () =>
      Object.fromEntries(
        (await ds.query(`SELECT id, "ageBadge" FROM product WHERE id = ANY($1)`, [[kids, toddler, both, adult, none, kept]])).map(
          (r) => [r.id, r.ageBadge],
        ),
      );
    expect(await badges()).toEqual({
      [kids]: 'kids',
      [toddler]: 'toddler',
      [both]: 'kids',
      [adult]: null,
      [none]: null,
      [kept]: 'toddler',
    });

    // once only: an admin's later choice is never overwritten
    await ds.query(`UPDATE product SET "ageBadge" = NULL WHERE id = $1`, [kids]);
    expect(await migration.run()).toBeNull();
    expect((await badges())[kids]).toBeNull();
  });
});

describe('storefront data', () => {
  it('view-product-categories: every series with its group, hidden ones included', async () => {
    const res = await request(http).get('/api/admin/view-product-categories');
    const adults = res.body.find((s) => s.id === S.adultsWomen);
    expect(adults.navGroup).toMatchObject({ name: 'Lumina by Tahams', slug: 'lumina-by-tahams', aliases: ['women'] });
    expect(res.body.find((s) => s.id === S.customize)).toMatchObject({ hideInMenu: true, slug: 'customize' });
  });
});
