/* Admin "Manage attributes" (colours, sizes, fabrics), end to end, against a
 * THROWAWAY Postgres database. Boots the real app with real logins.
 *
 *   GET    /admin/attributes/:kind        list, with how many products use each
 *   POST   /admin/attributes/:kind        create
 *   PUT    /admin/attributes/:kind/:id    rename (colour: also its code)
 *   DELETE /admin/attributes/:kind/:id    delete, refused while a product uses it
 * and the old POST add-color / add-size / add-fabric, DELETE deleteSize/:id,
 * which now follow the same rules.
 *
 * Database: <DB_NAME from .env>_attributes_e2e (or ATTRIBUTES_E2E_DB_NAME).
 * Created if missing and WIPED at the start of every run. Refuses names that
 * don't end in _e2e / _test and non-local hosts (unless
 * ATTRIBUTES_E2E_ALLOW_REMOTE=1).
 *
 *   npm run test:attributes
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

const envFile = dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.ATTRIBUTES_E2E_DB_NAME || `${BASE_DB}_attributes_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB))
  throw new Error(`Refusing to run: "${TEST_DB}" must end in _e2e or _test`);
if (TEST_DB === BASE_DB) throw new Error('Refusing to run: test database equals the app database');
if (
  !['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST)) &&
  process.env.ATTRIBUTES_E2E_ALLOW_REMOTE !== '1'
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
const PASSWORD = 'E2e-Attributes-Pass-2026';

let app: INestApplication;
let ds: DataSource;
let http: any;
let ownerToken: string;
let editorToken: string;
let orderStaffToken: string;
let customerToken: string;
let typeId: number;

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

const list = (kind: string, token: string | null = ownerToken) =>
  request(http).get(`/api/admin/attributes/${kind}`).set(auth(token));
const create = (kind: string, body: any, token: string | null = ownerToken) =>
  request(http).post(`/api/admin/attributes/${kind}`).set(auth(token)).send(body);
const update = (kind: string, id: number | string, body: any, token: string | null = ownerToken) =>
  request(http).put(`/api/admin/attributes/${kind}/${id}`).set(auth(token)).send(body);
const remove = (kind: string, id: number | string, token: string | null = ownerToken) =>
  request(http).delete(`/api/admin/attributes/${kind}/${id}`).set(auth(token));

const q = (sql: string, params?: any[]) => ds.query(sql, params);
const rowOf = async (table: string, id: number) =>
  (await q(`SELECT * FROM "${table}" WHERE id = $1`, [id]))[0];

let n = 0;
/** A product using these attributes, written straight into the database. */
async function product({
  colorId = null as number | null,
  fabricId = null as number | null,
  sizeIds = [] as number[],
  name = '',
}) {
  n += 1;
  const [p] = await q(
    `INSERT INTO product (name, "serialNo", description, "productId", "colorId", "fabricId", "sellingPrice", "ifStock", publishable)
     VALUES ($1, $2, 'e2e', $3, $4, $5, 500, true, true) RETURNING id`,
    [name || `Attr Tee ${n}`, `A-${n}`, `attr-tee-${n}`, colorId, fabricId],
  );
  const [pc] = await q(
    `INSERT INTO product_color ("productId", "colorId", "sortOrder") VALUES ($1, $2, 0) RETURNING id`,
    [p.id, colorId],
  );
  for (const sizeId of sizeIds) {
    await q(
      `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity) VALUES ($1, $2, $3, 1)`,
      [p.id, typeId, sizeId],
    );
    await q(
      `INSERT INTO product_variant ("productId", "productColorId", "sizeId", stock) VALUES ($1, $2, $3, 4)`,
      [p.id, pc.id, sizeId],
    );
  }
  return { id: Number(p.id), productColorId: Number(pc.id) };
}

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ logger: ['error', 'warn'] });
  app.setGlobalPrefix('api');
  await app.init();
  http = app.getHttpServer();
  ds = app.get(DataSource);
  const [{ current_database }] = await q('SELECT current_database()');
  if (current_database !== TEST_DB)
    throw new Error(`Connected to ${current_database}, expected ${TEST_DB}`);

  const roles = await q('SELECT id, key FROM roles WHERE key IS NOT NULL');
  const roleId = (key: string) => roles.find((r) => r.key === key).id;
  await insertUser('owner@attr.e2e', 'admin', roleId(OWNER_ROLE_KEY));
  await insertUser('editor@attr.e2e', 'admin', roleId('content_editor'));
  await insertUser('orders@attr.e2e', 'admin', roleId('order_staff'));
  await insertUser('customer@attr.e2e');
  ownerToken = await signin('owner@attr.e2e');
  editorToken = await signin('editor@attr.e2e');
  orderStaffToken = await signin('orders@attr.e2e');
  customerToken = await signin('customer@attr.e2e');

  const [{ id: cat }] = await q(`INSERT INTO category (name) VALUES ('Attr') RETURNING id`);
  const [{ id: sub }] = await q(
    `INSERT INTO "sub-category" (name, "categoryId") VALUES ('Attr Sub', $1) RETURNING id`,
    [cat],
  );
  [{ id: typeId }] = await q(
    `INSERT INTO "sub-sub-category" (name, "categoryId") VALUES ('Attr Tees', $1) RETURNING id`,
    [sub],
  );
});

afterAll(async () => {
  await app?.close();
});

describe('create', () => {
  it('creates a colour, size and fabric, with the name tidied and the code in capitals', async () => {
    const c = await create('colors', { name: '  Navy   Blue ', colorCode: '#001f54' });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ name: 'Navy Blue', colorCode: '#001F54', productCount: 0 });
    expect(await rowOf('colors', c.body.id)).toMatchObject({ name: 'Navy Blue', colorCode: '#001F54' });

    const s = await create('sizes', { name: 'XL' });
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ name: 'XL' });
    expect(s.body.colorCode).toBeUndefined();

    const f = await create('fabrics', { name: 'Cotton' });
    expect(f.status).toBe(201);
    expect(f.body).toMatchObject({ name: 'Cotton' });
  });

  it.each([
    ['colors', { name: 'navy blue', colorCode: '#111111' }],
    ['colors', { name: 'NAVY  BLUE', colorCode: '#111111' }],
    ['sizes', { name: 'xl' }],
    ['sizes', { name: ' Xl ' }],
    ['fabrics', { name: 'COTTON' }],
  ])('refuses a duplicate %s name whatever the capitals: %j', async (kind, body) => {
    const before = (await list(kind)).body.length;
    const res = await create(kind, body);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already a .* called/);
    expect((await list(kind)).body.length).toBe(before);
  });

  it('the same name in another kind is fine', async () => {
    const res = await create('fabrics', { name: 'XL' });
    expect(res.status).toBe(201);
    await remove('fabrics', res.body.id);
  });

  it('refuses a colour code another colour has (whatever the capitals or #)', async () => {
    const res = await create('colors', { name: 'Midnight', colorCode: '001F54' });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/"Navy Blue" already has the code/);
  });

  it.each([
    ['colors', { name: 'Red' }, /Pick the colour/],
    ['colors', { name: 'Red', colorCode: 'red' }, /must look like #1A2B3C/],
    ['colors', { name: '', colorCode: '#FF0000' }, /Enter a colour name/],
    ['sizes', { name: '   ' }, /Enter a size name/],
    ['sizes', {}, /Enter a size name/],
    ['fabrics', { name: 'x'.repeat(51) }, /at most 50/],
    ['fabrics', { name: 5 }, /must be text/],
    ['sizes', { name: 'XS', id: 1 }, /should not exist/],
  ])('refuses bad input for %s %j', async (kind, body, message) => {
    const res = await create(kind, body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.message)).toMatch(message);
  });

  it('unknown kind is 404', async () => {
    expect((await create('users', { name: 'x' })).status).toBe(404);
    expect((await list('users')).status).toBe(404);
  });

  it('two admins saving the same name at once: exactly one is saved', async () => {
    const results = await Promise.all(
      ['Linen', 'linen', 'LINEN', ' Linen ', 'LiNeN'].map((name) => create('fabrics', { name })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    const rows = await q(`SELECT name FROM fabric WHERE lower(name) = 'linen'`);
    expect(rows).toHaveLength(1);
  });
});

describe('who may do what', () => {
  it('content editor (catalog:manage) can list, create and edit, but not delete', async () => {
    expect((await list('sizes', editorToken)).status).toBe(200);
    const c = await create('sizes', { name: 'Editor Size' }, editorToken);
    expect(c.status).toBe(201);
    expect((await update('sizes', c.body.id, { name: 'Editor Size 2' }, editorToken)).status).toBe(200);
    expect((await remove('sizes', c.body.id, editorToken)).status).toBe(403);
    expect(await rowOf('size', c.body.id)).toBeTruthy();
    expect((await remove('sizes', c.body.id)).status).toBe(200);
  });

  it('order staff, customers and anonymous callers are refused', async () => {
    for (const [token, status] of [
      [orderStaffToken, 403],
      [customerToken, 403],
      [null, 401],
    ] as const) {
      expect((await list('colors', token)).status).toBe(status);
      expect((await create('sizes', { name: 'Nope' }, token)).status).toBe(status);
      expect((await update('sizes', 1, { name: 'Nope' }, token)).status).toBe(status);
      expect((await remove('sizes', 1, token)).status).toBe(status);
    }
    expect(await q(`SELECT id FROM size WHERE name = 'Nope'`)).toEqual([]);
  });
});

describe('edit', () => {
  let red: number;
  let maroon: number;
  beforeAll(async () => {
    red = (await create('colors', { name: 'Red', colorCode: '#FF0000' })).body.id;
    maroon = (await create('colors', { name: 'Maroon', colorCode: '#800000' })).body.id;
  });

  it('renames and changes the code', async () => {
    const res = await update('colors', red, { name: 'Bright Red', colorCode: '#ee0000' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: red, name: 'Bright Red', colorCode: '#EE0000' });
    expect(await rowOf('colors', red)).toMatchObject({ name: 'Bright Red', colorCode: '#EE0000' });
  });

  it('may change just the capitals of its own name', async () => {
    const res = await update('colors', red, { name: 'BRIGHT red' });
    expect(res.status).toBe(200);
    expect((await rowOf('colors', red)).name).toBe('BRIGHT red');
    await update('colors', red, { name: 'Bright Red' });
  });

  it("refuses another colour's name or code", async () => {
    const res = await update('colors', red, { name: 'maroon' });
    expect(res.status).toBe(409);
    const code = await update('colors', red, { colorCode: '#800000' });
    expect(code.status).toBe(409);
    expect(await rowOf('colors', red)).toMatchObject({ name: 'Bright Red', colorCode: '#EE0000' });
    expect((await rowOf('colors', maroon)).name).toBe('Maroon');
  });

  it('keeps an older duplicate name or odd code when they are not changed', async () => {
    // saved before these checks
    const [{ id: a }] = await q(`INSERT INTO colors (name, "colorCode") VALUES ('Olive', 'olive') RETURNING id`);
    const [{ id: b }] = await q(`INSERT INTO colors (name, "colorCode") VALUES ('OLIVE', '#808000') RETURNING id`);
    expect((await update('colors', a, { name: 'Olive', colorCode: 'olive' })).status).toBe(200);
    expect((await rowOf('colors', a)).colorCode).toBe('olive');
    // the list shows both, so the admin can tell them apart
    const names = (await list('colors')).body.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['Olive', 'OLIVE']));
    // renaming one away from the clash works
    expect((await update('colors', b, { name: 'Dark Olive' })).status).toBe(200);
  });

  it('refuses bad input and unknown ids', async () => {
    expect((await update('colors', red, { name: '  ' })).status).toBe(400);
    expect((await update('colors', red, { colorCode: 'nope' })).status).toBe(400);
    expect((await update('sizes', 999999, { name: 'Q' })).status).toBe(404);
    expect((await update('sizes', 'abc', { name: 'Q' })).status).toBe(400);
  });

  it('products keep their colour, size and fabric after a rename', async () => {
    const [{ id: m }] = await q(`INSERT INTO size (name) VALUES ('M') RETURNING id`);
    const [{ id: wool }] = await q(`INSERT INTO fabric (name) VALUES ('Wool') RETURNING id`);
    const p = await product({ colorId: maroon, fabricId: wool, sizeIds: [m] });
    expect((await update('sizes', m, { name: 'Medium' })).status).toBe(200);
    expect((await update('fabrics', wool, { name: 'Merino Wool' })).status).toBe(200);
    expect((await update('colors', maroon, { name: 'Wine' })).status).toBe(200);
    const [row] = await q(
      `SELECT c.name AS colour, f.name AS fabric FROM product p
         JOIN colors c ON c.id = p."colorId" JOIN fabric f ON f.id = p."fabricId" WHERE p.id = $1`,
      [p.id],
    );
    expect(row).toEqual({ colour: 'Wine', fabric: 'Merino Wool' });
    const [v] = await q(
      `SELECT s.name FROM product_variant v JOIN size s ON s.id = v."sizeId" WHERE v."productId" = $1`,
      [p.id],
    );
    expect(v.name).toBe('Medium');
  });

  it("renaming a size renames old cart lines that find their size by name, not other lines", async () => {
    const [{ id: l }] = await q(`INSERT INTO size (name) VALUES ('L') RETURNING id`);
    const p = await product({ sizeIds: [l] });
    const [v] = await q(`SELECT id FROM product_variant WHERE "productId" = $1`, [p.id]);
    const line = async (size: string, variantId: number | null) =>
      (
        await q(
          `INSERT INTO cart ("uniqueId", "productId", size, "Quantity", "ProductName", "variantId")
           VALUES (gen_random_uuid()::text, $1, $2, 1, 'Tee', $3) RETURNING id`,
          [p.id, size, variantId],
        )
      )[0].id;
    const legacy = await line('L', null);
    const linked = await line('L', v.id);
    const other = await line('XL', null);
    expect((await update('sizes', l, { name: 'Large' })).status).toBe(200);
    const sizeOf = async (id: number) => (await rowOf('cart', id)).size;
    expect(await sizeOf(legacy)).toBe('Large');
    expect(await sizeOf(linked)).toBe('L'); // what that order said; it has its variant
    expect(await sizeOf(other)).toBe('XL');
  });
});

describe('delete', () => {
  it('deletes what nothing uses', async () => {
    const f = await create('fabrics', { name: 'Unused Fabric' });
    const res = await remove('fabrics', f.body.id);
    expect(res.status).toBe(200);
    expect(await rowOf('fabric', f.body.id)).toBeUndefined();
    expect((await remove('fabrics', f.body.id)).status).toBe(404);
  });

  it('refuses a colour, size or fabric a product uses, naming the product', async () => {
    const colour = (await create('colors', { name: 'Teal', colorCode: '#008080' })).body.id;
    const size = (await create('sizes', { name: 'XXS' })).body.id;
    const fabric = (await create('fabrics', { name: 'Denim' })).body.id;
    await product({ colorId: colour, fabricId: fabric, sizeIds: [size], name: 'Teal Denim Tee' });

    for (const [kind, table, id] of [
      ['colors', 'colors', colour],
      ['sizes', 'size', size],
      ['fabrics', 'fabric', fabric],
    ] as const) {
      const res = await remove(kind, id);
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/1 product still uses it \(Teal Denim Tee\)/);
      expect(await rowOf(table, id)).toBeTruthy();
    }
    const listed = (await list('sizes')).body.find((s) => s.id === size);
    expect(listed.productCount).toBe(1);
  });

  it('a colour only in a product\'s extra colours (product_color) is in use, also once removed', async () => {
    const colour = (await create('colors', { name: 'Sand', colorCode: '#C2B280' })).body.id;
    const p = await product({});
    const [pc] = await q(
      `INSERT INTO product_color ("productId", "colorId", "sortOrder", retired) VALUES ($1, $2, 1, true) RETURNING id`,
      [p.id, colour],
    );
    expect((await remove('colors', colour)).status).toBe(409);
    await q(`DELETE FROM product_color WHERE id = $1`, [pc.id]);
    expect((await remove('colors', colour)).status).toBe(200);
  });

  it('a size only listed (no variant) is in use; one only a retired variant had is not', async () => {
    const listedOnly = (await create('sizes', { name: '3XL' })).body.id;
    const p = await product({});
    await q(
      `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity) VALUES ($1, $2, $3, 0)`,
      [p.id, typeId, listedOnly],
    );
    expect((await remove('sizes', listedOnly)).status).toBe(409);

    const retiredOnly = (await create('sizes', { name: '4XL' })).body.id;
    await q(
      `INSERT INTO product_variant ("productId", "productColorId", "sizeId", stock, retired) VALUES ($1, $2, $3, 0, true)`,
      [p.id, p.productColorId, retiredOnly],
    );
    expect((await remove('sizes', retiredOnly)).status).toBe(200);
    expect(await q(`SELECT id FROM product_variant WHERE "sizeId" = $1`, [retiredOnly])).toEqual([]);
  });

  it('counts a product once, and counts hidden and combined products', async () => {
    const colour = (await create('colors', { name: 'Coral', colorCode: '#FF7F50' })).body.id;
    const a = await product({ colorId: colour }); // product.colorId AND product_color
    const b = await product({ colorId: colour });
    await q(`UPDATE product SET publishable = false WHERE id = $1`, [a.id]);
    await q(`UPDATE product SET "mergedIntoId" = $2 WHERE id = $1`, [b.id, a.id]);
    const listed = (await list('colors')).body.find((c) => c.id === colour);
    expect(listed.productCount).toBe(2);
    expect((await remove('colors', colour)).body.message).toMatch(/2 products still use it/);
  });
});

describe('old endpoints follow the same rules', () => {
  it('add-color / add-size / add-fabric refuse duplicates and save only name (and code)', async () => {
    const dup = await request(http)
      .post('/api/admin/add-color')
      .set(auth(ownerToken))
      .send({ name: 'navy blue', colorCode: '#123456' });
    expect(dup.status).toBe(409);
    expect((await request(http).post('/api/admin/add-size').set(auth(ownerToken)).send({ name: 'XL' })).status).toBe(409);
    expect((await request(http).post('/api/admin/add-fabric').set(auth(ownerToken)).send({ name: 'cotton' })).status).toBe(409);

    const ok = await request(http)
      .post('/api/admin/add-size')
      .set(auth(ownerToken))
      .send({ name: '5XL', id: 1 });
    expect(ok.status).toBe(201);
    expect(ok.body.id).not.toBe(1);
    expect(ok.body.name).toBe('5XL');
  });

  it('deleteSize refuses a size in use (it used to delete it and its stock)', async () => {
    const size = (await create('sizes', { name: '6XL' })).body.id;
    await product({ sizeIds: [size] });
    const res = await request(http).delete(`/api/admin/deleteSize/${size}`).set(auth(ownerToken));
    expect(res.status).toBe(409);
    expect(await rowOf('size', size)).toBeTruthy();
    expect(await q(`SELECT id FROM product_variant WHERE "sizeId" = $1`, [size])).toHaveLength(1);
    expect((await request(http).delete('/api/admin/deleteSize/999999').set(auth(ownerToken))).status).toBe(404);
  });
});

describe('audit log', () => {
  it('records creates, edits and deletes, and refused deletes as failed', async () => {
    const rows = await q(
      `SELECT action, success FROM audit_logs WHERE action LIKE 'catalog.attribute_%' ORDER BY id`,
    );
    const actions = new Set(rows.map((r) => r.action));
    expect(actions).toEqual(
      new Set(['catalog.attribute_create', 'catalog.attribute_update', 'catalog.attribute_delete']),
    );
    expect(rows.some((r) => r.action === 'catalog.attribute_delete' && r.success === false)).toBe(true);
    expect(rows.some((r) => r.action === 'catalog.attribute_delete' && r.success === true)).toBe(true);
  });
});
