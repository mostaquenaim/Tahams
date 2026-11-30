/* Bulk discount end-to-end (PUT /admin/update-discount + its preview).
 *
 * Boots the real app against a THROWAWAY Postgres database and checks the
 * single-statement UPDATE against real rows: only products in the chosen
 * product types change, a product in several sizes counts once, empty and
 * unknown types are reported, invalid input changes nothing, and the audit
 * row names the action.
 *
 * Database: <DB_NAME from .env>_discount_e2e (or DISCOUNT_E2E_DB_NAME),
 * created if missing and WIPED at the start of every run. Same safety rules
 * as test/rbac.e2e-spec.ts: the name must end in _e2e/_test and the host
 * must be local unless DISCOUNT_E2E_ALLOW_REMOTE=1.
 *
 *   npm run test:discount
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
import { ProductEntity } from 'src/Global/Entities/product.entity';
import { SubSubCategoryEntity } from 'src/Global/Entities/subSubCategory.entity';
import { ProductSizeCategoryEntity } from 'src/Global/Entities/productSizeCategory.entity';

jest.setTimeout(5 * 60 * 1000);

const envFile =
  dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.DISCOUNT_E2E_DB_NAME || `${BASE_DB}_discount_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB)) {
  throw new Error(
    `Refusing to run: test database "${TEST_DB}" must end in _e2e or _test`,
  );
}
if (TEST_DB === BASE_DB) {
  throw new Error('Refusing to run: test database equals the app database');
}
if (
  !['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST)) &&
  process.env.DISCOUNT_E2E_ALLOW_REMOTE !== '1'
) {
  throw new Error(`Refusing to run against non-local DB host "${DB_HOST}"`);
}
// Before AppModule is imported (ConfigModule keeps an existing env value).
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
let token: string;
const types: Record<'shirts' | 'pants' | 'empty', number> = {} as any;
const products: Record<'a' | 'b' | 'c', number> = {} as any;

const call = async (method: 'get' | 'put', path: string, body?: any) => {
  let r = request(app.getHttpServer())
    [method](`/api${path}`)
    .set('Authorization', `Bearer ${token}`);
  if (body !== undefined) r = r.send(body);
  const res = await r;
  return { status: res.status, body: res.body };
};

const discounts = async () => {
  const rows = await ds
    .getRepository(ProductEntity)
    .find({ select: { id: true, discountPercentage: true } });
  return Object.fromEntries(
    Object.entries(products).map(([key, id]) => [
      key,
      rows.find((r) => r.id === id).discountPercentage,
    ]),
  );
};

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = moduleRef.createNestApplication({ logger: ['error'] });
  app.setGlobalPrefix('api'); // as in main.ts
  await app.init();

  ds = app.get(DataSource);
  const [{ current_database }] = await ds.query('SELECT current_database()');
  if (current_database !== TEST_DB)
    throw new Error(`Connected to "${current_database}" - aborting`);

  // Owner, signed in through the real endpoint
  const [{ id: ownerRoleId }] = await ds.query(
    'SELECT id FROM roles WHERE key = $1',
    [OWNER_ROLE_KEY],
  );
  const password = 'E2e-Discount-Pass-2026';
  const email = 'e2e-discount-owner@test.local';
  await ds.query(
    `INSERT INTO users (name, email, password, role, "uniqueId", "staffRoleId", "staffActive")
     VALUES ($1, $2, $3, 'admin', $4, $5, true)`,
    [
      'owner',
      email,
      await bcrypt.hash(password, 10),
      `e2e-${email}`,
      ownerRoleId,
    ],
  );
  const signin = await request(app.getHttpServer())
    .post('/api/admin/signin')
    .send({ email, password });
  token = signin.body?.access_token;
  if (!token) throw new Error(`signin failed: ${JSON.stringify(signin.body)}`);

  // shirts: a (two sizes), b    pants: b, c    empty: nothing
  const typeRepo = ds.getRepository(SubSubCategoryEntity);
  for (const name of ['shirts', 'pants', 'empty'] as const) {
    types[name] = (await typeRepo.save(typeRepo.create({ name }))).id;
  }
  const productRepo = ds.getRepository(ProductEntity);
  for (const key of ['a', 'b', 'c'] as const) {
    products[key] = (
      await productRepo.save(
        productRepo.create({ name: key, serialNo: key, description: key }),
      )
    ).id;
  }
  const stock = ds.getRepository(ProductSizeCategoryEntity);
  const link = (product: number, type: number) =>
    stock.save(
      stock.create({
        product: { id: product } as any,
        category: { id: type } as any,
        quantity: 1,
      }),
    );
  await link(products.a, types.shirts);
  await link(products.a, types.shirts); // a second size of the same product
  await link(products.b, types.shirts);
  await link(products.b, types.pants);
  await link(products.c, types.pants);
});

afterAll(async () => {
  await app?.close();
});

describe('GET /admin/update-discount/preview', () => {
  it('counts each affected product once', async () => {
    const res = await call(
      'get',
      `/admin/update-discount/preview?categoryIds=${types.shirts}`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ productTypeCount: 1, productCount: 2 });

    const both = await call(
      'get',
      `/admin/update-discount/preview?categoryIds=${types.shirts},${types.pants}`,
    );
    expect(both.body).toEqual({ productTypeCount: 2, productCount: 3 });
  });

  it('reports an empty type as zero products', async () => {
    const res = await call(
      'get',
      `/admin/update-discount/preview?categoryIds=${types.empty}`,
    );
    expect(res.body).toEqual({ productTypeCount: 1, productCount: 0 });
  });

  it('refuses bad and unknown ids', async () => {
    expect(
      (await call('get', '/admin/update-discount/preview?categoryIds=1.5'))
        .status,
    ).toBe(400);
    expect((await call('get', '/admin/update-discount/preview')).status).toBe(
      400,
    );
    expect(
      (await call('get', '/admin/update-discount/preview?categoryIds=999999'))
        .status,
    ).toBe(404);
  });
});

describe('PUT /admin/update-discount', () => {
  it('updates exactly the products in the chosen types, in one statement', async () => {
    const res = await call('put', '/admin/update-discount', {
      categoryIds: [types.shirts, types.shirts],
      discountPercentage: 25,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      message: 'Discount set to 25% on 2 products.',
      updatedCount: 2,
    });
    expect(await discounts()).toEqual({ a: 25, b: 25, c: 0 });
  });

  it('0 removes the discount', async () => {
    const res = await call('put', '/admin/update-discount', {
      categoryIds: [types.shirts],
      discountPercentage: 0,
    });
    expect(res.body.updatedCount).toBe(2);
    expect(await discounts()).toEqual({ a: 0, b: 0, c: 0 });
  });

  it('says so when the types have no products', async () => {
    const res = await call('put', '/admin/update-discount', {
      categoryIds: [types.empty],
      discountPercentage: 10,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      message: 'The selected product types have no products; nothing changed.',
      updatedCount: 0,
    });
  });

  // bodies are built lazily: the type ids only exist after beforeAll
  it.each<[string, () => object, number]>([
    [
      'a decimal',
      () => ({ categoryIds: [types.pants], discountPercentage: 12.5 }),
      400,
    ],
    [
      'over 100',
      () => ({ categoryIds: [types.pants], discountPercentage: 101 }),
      400,
    ],
    ['no types', () => ({ categoryIds: [], discountPercentage: 10 }), 400],
    [
      'an unknown type',
      () => ({ categoryIds: [999999], discountPercentage: 10 }),
      404,
    ],
    [
      'an unknown type next to a real one',
      () => ({ categoryIds: [types.pants, 999999], discountPercentage: 10 }),
      404,
    ],
  ])('refuses %s and changes nothing', async (_label, body, status) => {
    const res = await call('put', '/admin/update-discount', body());
    expect(res.status).toBe(status);
    expect(await discounts()).toEqual({ a: 0, b: 0, c: 0 });
  });

  it('audits the change in business terms', async () => {
    const rows = await ds.query(
      `SELECT action, entity, changes, success FROM audit_logs
       WHERE action = 'pricing.bulk_discount' AND success = true ORDER BY id`,
    );
    expect(rows[0]).toMatchObject({
      action: 'pricing.bulk_discount',
      entity: 'sub_sub_category',
      changes: {
        categoryIds: [types.shirts, types.shirts],
        discountPercentage: 25,
        updatedCount: 2,
      },
    });
    const failed = await ds.query(
      `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'pricing.bulk_discount' AND success = false`,
    );
    expect(failed[0].n).toBe(2); // the two 404s ran the handler; 400s stop at the pipe
  });
});
