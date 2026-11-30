/* Product variants, phase 1: end-to-end checks of the shadow mirror.
 *
 * Boots the real app against a THROWAWAY Postgres database and drives the
 * real AdminService paths that write stock (create product, edit product,
 * stock adjustment, order placement, product delete), checking after each
 * that product_variant mirrors product_size_category exactly - using the
 * same read-only check (src/Variants/variant-check.ts) that is run against
 * production.
 *
 * Also checks: deploying onto existing data (full sync), idempotency,
 * concurrent syncs, that a broken mirror never fails a real write, and
 * that deletes the old schema allows are still allowed.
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

import { checkMirror, checkDataShape } from 'src/Variants/variant-check';
import type { AdminService as AdminServiceType } from 'src/Admin/Services/admin.service';
import type { VariantSyncService as SyncType } from 'src/Variants/variant-sync.service';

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
process.env.VARIANT_SYNC = 'on';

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
let sync: SyncType;
const q = (sql: string, params?: any[]) => ds.query(sql, params);

// seed ids
let men: number; // sub-sub-category "T-Shirt, Men"
let women: number; // sub-sub-category "T-Shirt, Women"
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
  return name;
}

// catsInfo as the admin form sends it: [catId, [sizeId, qty], ..., catId, ...]
const catsInfo = (spec: [number, [string, number][]][]) =>
  JSON.stringify(
    spec.flatMap(([cat, sizes]) => [
      cat,
      ...sizes.map(([s, n]) => [size[s], n]),
    ]),
  );

async function expectMirrorOk() {
  const r = await checkMirror(q);
  expect({
    missing: r.missing,
    extra: r.extra,
    stockMismatch: r.stockMismatch,
    colorMismatch: r.colorMismatch,
  }).toEqual({
    missing: [],
    extra: [],
    stockMismatch: [],
    colorMismatch: [],
  });
  expect(r.ok).toBe(true);
}

const variantsOf = (productId: number) =>
  q(
    `SELECT v.id, v."categoryId", s.name AS size, v.stock, pc."colorId"
     FROM product_variant v
     JOIN product_color pc ON pc.id = v."productColorId"
     LEFT JOIN size s ON s.id = v."sizeId"
     WHERE v."productId" = $1 ORDER BY v."categoryId", s.name`,
    [productId],
  );

let n = 0;
async function newProduct(
  colorName: string,
  spec: [number, [string, number][]][],
) {
  n += 1;
  return admin.createNewProduct({
    name: `E2E Tee ${n}`,
    serialNo: `E2E-${n}`,
    description: 'e2e',
    color: colorName,
    catsInfo: catsInfo(spec),
    filename: await makeImage(),
    sellingPrice: 1000,
    publishable: true,
  });
}

beforeAll(async () => {
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const { AdminService } = await import('src/Admin/Services/admin.service');
  const { VariantSyncService } = await import(
    'src/Variants/variant-sync.service'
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
  sync = app.get(VariantSyncService, { strict: false });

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
  await q(`INSERT INTO "delivery-status" (id, name) VALUES (1, 'Pending'), (7, 'Cancelled')`);
  await q(
    `INSERT INTO "payment-method" (id, name) VALUES (1, 'Cash on delivery'), (8, 'Pay at pickup')`,
  );
});

afterAll(async () => {
  await app?.close();
  for (const f of createdFiles) fs.rmSync(f, { force: true });
  const thumb = join(UPLOADS, 'thumb');
  if (fs.existsSync(thumb) && fs.readdirSync(thumb).length === 0)
    fs.rmdirSync(thumb);
  if (
    !uploadsExisted &&
    fs.existsSync(UPLOADS) &&
    fs.readdirSync(UPLOADS).length === 0
  )
    fs.rmdirSync(UPLOADS);
});

describe('schema', () => {
  it('creates the two new tables with cascading foreign keys', async () => {
    const fks = await q(`
      SELECT tc.table_name, kcu.column_name, rc.delete_rule
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
      JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_name IN ('product_variant', 'product_color')
      ORDER BY 1, 2`);
    expect(fks).toEqual([
      {
        table_name: 'product_color',
        column_name: 'colorId',
        delete_rule: 'CASCADE',
      },
      {
        table_name: 'product_color',
        column_name: 'productId',
        delete_rule: 'CASCADE',
      },
      {
        table_name: 'product_variant',
        column_name: 'categoryId',
        delete_rule: 'CASCADE',
      },
      {
        table_name: 'product_variant',
        column_name: 'productColorId',
        delete_rule: 'CASCADE',
      },
      {
        table_name: 'product_variant',
        column_name: 'productId',
        delete_rule: 'CASCADE',
      },
      {
        table_name: 'product_variant',
        column_name: 'sizeId',
        delete_rule: 'CASCADE',
      },
    ]);
  });

  it('adds no column and no foreign key to any existing table', async () => {
    // Everything referencing the new tables must live IN the new tables.
    const refs = await q(`
      SELECT tc.table_name FROM information_schema.table_constraints tc
      JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND ccu.table_name IN ('product_variant', 'product_color')
        AND tc.table_name NOT IN ('product_variant', 'product_color')`);
    expect(refs).toEqual([]);
  });
});

describe('real write paths keep the mirror exact', () => {
  let p: any;

  it('create product (two gender lines, a zero-stock size)', async () => {
    p = await newProduct('Red', [
      [
        men,
        [
          ['S', 5],
          ['M', 0],
          ['L', 3],
        ],
      ],
      [women, [['S', 2]]],
    ]);
    await expectMirrorOk();
    const v = await variantsOf(p.id);
    expect(v.map((r) => [r.categoryId, r.size, r.stock, r.colorId])).toEqual([
      [men, 'L', 3, color.Red.id],
      [men, 'M', 0, color.Red.id],
      [men, 'S', 5, color.Red.id],
      [women, 'S', 2, color.Red.id],
    ]);
  });

  it('edit product: recreated stock rows keep variant ids; colour, size and stock changes follow', async () => {
    const before = await variantsOf(p.id);
    const idOf = (rows: any[], cat: number, s: string) =>
      rows.find((r) => r.categoryId === cat && r.size === s)?.id;

    await admin.updateProduct(
      p.id,
      {
        colorCode: color.Blue.code,
        ifStock: 'true',
        catsInfo: catsInfo([
          [
            men,
            [
              ['S', 4],
              ['L', 3],
              ['XL', 1],
            ],
          ], // M removed, XL added, S changed
          [women, [['S', 2]]],
        ]),
      },
      null,
    );
    await expectMirrorOk();
    const after = await variantsOf(p.id);
    expect(
      after.map((r) => [r.categoryId, r.size, r.stock, r.colorId]),
    ).toEqual([
      [men, 'L', 3, color.Blue.id],
      [men, 'S', 4, color.Blue.id],
      [men, 'XL', 1, color.Blue.id],
      [women, 'S', 2, color.Blue.id],
    ]);
    // the same rows, not new ones
    expect(idOf(after, men, 'S')).toBe(idOf(before, men, 'S'));
    expect(idOf(after, men, 'L')).toBe(idOf(before, men, 'L'));
    expect(idOf(after, women, 'S')).toBe(idOf(before, women, 'S'));
  });

  it('stock adjustment (admin inventory page)', async () => {
    const [row] = await q(
      `SELECT id FROM product_size_category WHERE "productId" = $1 AND "categoryId" = $2 AND "sizeId" = $3`,
      [p.id, men, size.L],
    );
    await admin.updateProductStock(p.id, { [row.id]: -2 });
    await expectMirrorOk();
    const v = await variantsOf(p.id);
    expect(v.find((r) => r.categoryId === men && r.size === 'L').stock).toBe(1);
  });

  it('placing an order deducts stock and the mirror follows', async () => {
    const product = await q(`SELECT "productId" FROM product WHERE id = $1`, [
      p.id,
    ]);
    const cart = await admin.createNewCart({
      productId: product[0].productId,
      category: men,
      size: 'S',
      Quantity: 3,
      colorId: color.Blue.id,
      customerEmail: 'e2e-shopper@test.local',
    });
    const order = await admin.createNewBuy({
      carts: [(cart as any).id],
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
    expect(order.id).toBeDefined();
    await expectMirrorOk();
    const v = await variantsOf(p.id);
    expect(v.find((r) => r.categoryId === men && r.size === 'S').stock).toBe(1); // 4 - 3
  });

  it('an order that fails (not enough stock) changes nothing', async () => {
    const product = await q(`SELECT "productId" FROM product WHERE id = $1`, [
      p.id,
    ]);
    const cart = await admin.createNewCart({
      productId: product[0].productId,
      category: women,
      size: 'S',
      Quantity: 9,
      colorId: color.Blue.id,
      customerEmail: 'e2e-shopper@test.local',
    });
    await expect(
      admin.createNewBuy({
        carts: [(cart as any).id],
        fullName: 'E2E Shopper',
        phone_no: '01712345678',
        address: 'Road 1',
        region: 'Dhaka',
        city: 'Dhaka - North',
        isPickup: true,
        deliveryFee: 0,
      }),
    ).rejects.toThrow(/only 2/i);
    await expectMirrorOk();
  });

  it('cancel, approved return and order delete put stock back, and the mirror follows', async () => {
    const womenS = async () =>
      (await variantsOf(p.id)).find(
        (r) => r.categoryId === women && r.size === 'S',
      ).stock;
    const [{ productId: slug }] = await q(
      `SELECT "productId" FROM product WHERE id = $1`,
      [p.id],
    );
    const who = 'e2e-returns@test.local';
    const place = async (qty: number) => {
      const cart: any = await admin.createNewCart({
        productId: slug,
        category: women,
        size: 'S',
        Quantity: qty,
        colorId: color.Blue.id,
        customerEmail: who,
      });
      const order: any = await admin.createNewBuy({
        carts: [cart.id],
        fullName: 'E2E Returns',
        phone_no: '01712345678',
        address: 'Road 1',
        region: 'Dhaka',
        city: 'Dhaka - North',
        isPickup: true,
        pickupCenter: 'Showroom',
        deliveryFee: 0,
        paymentMethodId: 8,
      });
      return { cart, order };
    };
    const start = await womenS();
    expect(start).toBe(2);

    // whole order cancelled
    const a = await place(2);
    expect(await womenS()).toBe(0);
    await admin.updateBuyingHistoryStatusByToken(a.order.trackingToken, {
      dateKey: 'cancelDate',
      statusName: 'Cancelled',
      cancelDate: new Date().toISOString(),
    });
    await expectMirrorOk();
    expect(await womenS()).toBe(2);

    // one unit of a line returned (request approved)
    const b = await place(2);
    const { createdReturns } = await admin.confirmReturnOrCancellation(
      [{ cartId: b.cart.id, quantity: 1 }],
      'Too big',
      b.order.trackingToken,
      who,
    );
    await admin.updateApproveReq(createdReturns[0].id);
    await expectMirrorOk();
    expect(await womenS()).toBe(1);

    // order deleted by admin: the rest comes back
    await admin.deleteHistory(b.order.trackingToken);
    await expectMirrorOk();
    expect(await womenS()).toBe(2);
  });

  it('deleting the product still works and removes its variants', async () => {
    const other = await newProduct('Red', [[men, [['S', 1]]]]);
    await admin.deleteProductById(other.id);
    expect(await q(`SELECT id FROM product WHERE id = $1`, [other.id])).toEqual(
      [],
    );
    expect(await variantsOf(other.id)).toEqual([]);
    expect(
      await q(`SELECT id FROM product_color WHERE "productId" = $1`, [
        other.id,
      ]),
    ).toEqual([]);
    await expectMirrorOk();
  });

  it('deleting a size no product uses still works', async () => {
    // XL is used by p above; make a fresh unused size.
    const [{ id }] = await q(
      `INSERT INTO size (name) VALUES ('XXL') RETURNING id`,
    );
    await admin.deleteSizeById(id);
    // deleteSizeById doesn't await its delete; give it a moment.
    await new Promise((r) => setTimeout(r, 300));
    expect(await q(`SELECT id FROM size WHERE id = $1`, [id])).toEqual([]);
  });
});

describe('deploying onto existing data', () => {
  it('full sync mirrors products created before the feature existed, and is idempotent', async () => {
    // Simulate pre-deploy data: write product + stock rows directly, as the
    // old code would have, with no variants at all.
    const [prod] = await q(
      `INSERT INTO product (name, "serialNo", description, "colorId", "sellingPrice")
       VALUES ('Legacy', 'L-1', 'legacy', $1, 900) RETURNING id`,
      [color.Red.id],
    );
    const [noColor] = await q(
      `INSERT INTO product (name, "serialNo", description) VALUES ('Legacy no colour', 'L-2', 'x') RETURNING id`,
    );
    await q(
      `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity) VALUES
        ($1, $2, $3, 7), ($1, $2, $4, 0), ($1, $5, $3, 1),
        ($1, $5, NULL, 0),                -- category row without size
        ($1, $2, $3, 99),                 -- duplicate key: lowest id (7) wins
        ($6, $2, $3, 2)`,
      [prod.id, men, size.S, size.M, women, noColor.id],
    );
    expect((await checkMirror(q)).ok).toBe(false);

    const shape = await checkDataShape(q);
    expect(shape.duplicateKeys).toEqual([
      { productId: prod.id, categoryId: men, sizeId: size.S, rows: 2 },
    ]);

    const first = await sync.syncAllSafely();
    expect(first.failed).toBe(0);
    expect(first.changed).toBe(2);
    await expectMirrorOk();
    expect(
      (await variantsOf(prod.id)).find(
        (r) => r.categoryId === men && r.size === 'S',
      ).stock,
    ).toBe(7);
    const [nc] = await q(
      `SELECT "colorId" FROM product_color WHERE "productId" = $1`,
      [noColor.id],
    );
    expect(nc.colorId).toBeNull();

    const second = await sync.syncAllSafely();
    expect(second.changed).toBe(0);
    expect(second.failed).toBe(0);
  });

  it('concurrent syncs of one product never duplicate rows', async () => {
    const [prod] = await q(
      `INSERT INTO product (name, "serialNo", description, "colorId") VALUES ('Race', 'R-1', 'x', $1) RETURNING id`,
      [color.Red.id],
    );
    await q(
      `INSERT INTO product_size_category ("productId", "categoryId", "sizeId", quantity) VALUES
        ($1, $2, NULL, 0), ($1, $2, $3, 4)`,
      [prod.id, men, size.S],
    );
    await Promise.all(
      Array.from({ length: 8 }, () => sync.syncProduct(prod.id)),
    );
    expect(
      await q(`SELECT id FROM product_color WHERE "productId" = $1`, [prod.id]),
    ).toHaveLength(1);
    expect(await variantsOf(prod.id)).toHaveLength(2);
    await expectMirrorOk();
  });
});

describe('a broken mirror never breaks a real write', () => {
  it('stock adjustment succeeds even when the variant table is unusable', async () => {
    const p = await newProduct('Red', [[men, [['S', 5]]]]);
    const [row] = await q(
      `SELECT id FROM product_size_category WHERE "productId" = $1`,
      [p.id],
    );

    await q(`ALTER TABLE product_variant RENAME TO product_variant_off`);
    try {
      await expect(
        admin.updateProductStock(p.id, { [row.id]: -1 }),
      ).resolves.toEqual({ updated: 1 });
      const [after] = await q(
        `SELECT quantity FROM product_size_category WHERE id = $1`,
        [row.id],
      );
      expect(after.quantity).toBe(4);
    } finally {
      await q(`ALTER TABLE product_variant_off RENAME TO product_variant`);
    }

    // The next sync repairs the drift.
    expect((await checkMirror(q)).ok).toBe(false);
    await sync.syncAllSafely();
    await expectMirrorOk();
  });

  it('VARIANT_SYNC=off turns every sync into a no-op', async () => {
    process.env.VARIANT_SYNC = 'off';
    try {
      expect(await sync.syncProductSafely(1)).toBeNull();
      expect(await sync.syncAllSafely()).toEqual({
        products: 0,
        changed: 0,
        failed: 0,
        duplicateKeys: 0,
      });
    } finally {
      process.env.VARIANT_SYNC = 'on';
    }
  });
});
