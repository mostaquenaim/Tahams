/* Pop-ups end to end, against a THROWAWAY Postgres database.
 *
 *   1. legacy migration - builds the OLD schema (naive +6h times, isActive,
 *      active_pop_up table) with realistic rows, boots the real app on it and
 *      checks every time converts to the exact intended instant
 *   2. database rules   - no-overlap exclusion + enabled-window check hold
 *      even for raw SQL and for two saves at the same moment
 *   3. HTTP API         - validation, conflicts, versions, uploads (files
 *      cleaned up on every failure / replace / delete), exact on-time
 *      switching by the database clock, permissions, audit rows
 *
 * Database: <DB_NAME from .env>_popups_e2e (or POPUPS_E2E_DB_NAME). Created if
 * missing and WIPED at the start of every run. Refuses names that don't end
 * in _e2e / _test and non-local hosts (unless POPUPS_E2E_ALLOW_REMOTE=1).
 *
 *   npm run test:pop-ups
 */
import 'reflect-metadata';
import { promises as fs } from 'fs';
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
const TEST_DB = process.env.POPUPS_E2E_DB_NAME || `${BASE_DB}_popups_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB))
  throw new Error(`Refusing to run: "${TEST_DB}" must end in _e2e or _test`);
if (TEST_DB === BASE_DB)
  throw new Error('Refusing to run: test database equals the app database');
if (
  !['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST)) &&
  process.env.POPUPS_E2E_ALLOW_REMOTE !== '1'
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
const UPLOADS = join(process.cwd(), 'uploads');
const PASSWORD = 'E2e-Popups-Pass-2026';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// Bangladesh wall clock of an instant, as the old code would have shown it.
const bdWall = (d: Date) =>
  new Date(d.getTime() + 6 * HOUR).toISOString().slice(0, 19).replace('T', ' ');
// The value the OLD admin form stored for an intended instant: BD wall + 6h.
const legacyStored = (d: Date) => bdWall(new Date(d.getTime() + 6 * HOUR));
// "2026-11-27T17:00+06:00" (minute precision, like the admin form sends)
const bdIso = (d: Date) => `${bdWall(d).slice(0, 16).replace(' ', 'T')}+06:00`;
const floorMinute = (d: Date) =>
  new Date(Math.floor(d.getTime() / 60000) * 60000);

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
]);
const JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(64, 2),
]);

let app: INestApplication;
let ds: DataSource;
let http: any;
let ownerToken: string;
let customerToken: string;
let editorToken: string;
let orderStaffToken: string;
let dbNow: Date;

// Intended instants of the legacy rows.
let legacyLiveStart: Date,
  legacyLiveEnd: Date,
  legacyOldStart: Date,
  legacyOldEnd: Date;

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

  // The pre-change schema, exactly as the old entities created it.
  await db.query(`
    CREATE TABLE pop_up (
      id SERIAL PRIMARY KEY,
      filename varchar NOT NULL,
      title varchar NOT NULL UNIQUE,
      url varchar,
      "isActive" boolean NOT NULL DEFAULT true,
      "startDate" timestamp,
      "endDate" timestamp,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      "updatedAt" timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE active_pop_up (
      id SERIAL PRIMARY KEY,
      "popupId" integer REFERENCES pop_up(id)
    );`);

  const [{ now }] = (await db.query('SELECT now() AS now')).rows;
  const t = floorMinute(new Date(now));
  legacyLiveStart = new Date(t.getTime() - DAY);
  legacyLiveEnd = new Date(t.getTime() + 10 * DAY);
  legacyOldStart = new Date('2025-05-01T04:00:00Z');
  legacyOldEnd = new Date('2025-05-10T17:59:00Z');

  const insert = (
    title: string,
    isActive: boolean,
    start: string | null,
    end: string | null,
    createdAt: string,
  ) =>
    db.query(
      `INSERT INTO pop_up (filename, title, url, "isActive", "startDate", "endDate", "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        `legacy-${title.toLowerCase().replace(/\s+/g, '-')}.jpg-1750000000000`,
        title,
        null,
        isActive,
        start,
        end,
        createdAt,
      ],
    );
  // saved after the 2025-06-26 "+6h fix": stored = BD wall + 6h
  const live = await insert(
    'Legacy Live',
    true,
    legacyStored(legacyLiveStart),
    legacyStored(legacyLiveEnd),
    '2026-11-20 10:00:00',
  );
  // saved before it: stored = BD wall exactly
  await insert(
    'Legacy Old',
    false,
    bdWall(legacyOldStart),
    bdWall(legacyOldEnd),
    '2025-05-01 09:00:00',
  );
  await insert('Legacy No Dates', true, null, null, '2026-01-01 09:00:00');
  // flagged active but not the chosen one: must NOT be enabled
  await insert(
    'Legacy Flagged',
    true,
    legacyStored(new Date(t.getTime() + 20 * DAY)),
    legacyStored(new Date(t.getTime() + 25 * DAY)),
    '2026-11-21 10:00:00',
  );
  await db.query('INSERT INTO active_pop_up ("popupId") VALUES ($1)', [
    live.rows[0].id,
  ]);
  await db.end();
}

const auth = (token?: string) =>
  token ? { Authorization: `Bearer ${token}` } : {};
const get = (path: string, token?: string) =>
  request(http).get(`/api${path}`).set(auth(token));

type Form = {
  title?: string;
  url?: string;
  startsAt?: string;
  endsAt?: string;
  enabled?: string;
  version?: string;
};
const send = (
  method: 'post' | 'put',
  path: string,
  token: string,
  form: Form,
  image?: { buf: Buffer; name: string; type: string },
) => {
  let r = request(http)[method](`/api${path}`).set(auth(token));
  for (const [k, v] of Object.entries(form))
    if (v !== undefined) r = r.field(k, v);
  if (image)
    r = r.attach('image', image.buf, {
      filename: image.name,
      contentType: image.type,
    });
  return r;
};
const png = { buf: PNG, name: 'promo.png', type: 'image/png' };
const jpg = { buf: JPG, name: 'promo.jpg', type: 'image/jpeg' };

const popupFiles = async () =>
  (await fs.readdir(UPLOADS).catch(() => [] as string[]))
    .filter((f) => f.startsWith('popup-'))
    .sort();
const fileExists = (name: string) =>
  fs.access(join(UPLOADS, name)).then(
    () => true,
    () => false,
  );

async function insertUser(
  email: string,
  role = 'customer',
  staffRoleId: number | null = null,
) {
  const hash = await bcrypt.hash(PASSWORD, await bcrypt.genSalt());
  const rows = await ds.query(
    `INSERT INTO users (name, email, password, role, "uniqueId", "staffRoleId", "staffActive")
     VALUES ($1, $2, $3, $4, $5, $6, true) RETURNING id`,
    [email.split('@')[0], email, hash, role, `e2e-${email}`, staffRoleId],
  );
  return rows[0].id as number;
}
async function signin(email: string) {
  const res = await request(http)
    .post('/api/admin/signin')
    .send({ email, password: PASSWORD });
  if (!res.body?.access_token)
    throw new Error(`signin ${email}: ${JSON.stringify(res.body)}`);
  return res.body.access_token as string;
}

const createdFiles: string[] = [];

beforeAll(async () => {
  await fs.mkdir(UPLOADS, { recursive: true });
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = moduleRef.createNestApplication({ logger: ['error', 'warn'] });
  app.setGlobalPrefix('api');
  await app.init(); // synchronize + legacy migration (onApplicationBootstrap)
  http = app.getHttpServer();
  ds = app.get(DataSource);
  const [{ current_database }] = await ds.query('SELECT current_database()');
  if (current_database !== TEST_DB)
    throw new Error(`Connected to ${current_database}, expected ${TEST_DB}`);
  dbNow = new Date((await ds.query('SELECT now() AS now'))[0].now);

  const roles = await ds.query(
    'SELECT id, key FROM roles WHERE key IS NOT NULL',
  );
  const roleId = (key: string) => roles.find((r) => r.key === key).id;
  await insertUser('owner@popups.e2e', 'admin', roleId(OWNER_ROLE_KEY));
  await insertUser('customer@popups.e2e');
  await insertUser('editor@popups.e2e', 'admin', roleId('content_editor'));
  await insertUser('orders@popups.e2e', 'admin', roleId('order_staff'));
  ownerToken = await signin('owner@popups.e2e');
  customerToken = await signin('customer@popups.e2e');
  editorToken = await signin('editor@popups.e2e');
  orderStaffToken = await signin('orders@popups.e2e');
});

afterAll(async () => {
  for (const f of new Set([...createdFiles, ...(await popupFiles())]))
    await fs.unlink(join(UPLOADS, f)).catch(() => undefined);
  await app?.close();
});

const row = async (title: string) =>
  (
    await ds.query(
      `SELECT id, enabled, "startsAt", "endsAt", version, filename FROM pop_up WHERE title = $1`,
      [title],
    )
  )[0];

/* ------------------------------------------------------------------ */

describe('legacy migration', () => {
  it('converts times saved after the +6h fix to the exact intended instant', async () => {
    const r = await row('Legacy Live');
    expect(new Date(r.startsAt).toISOString()).toBe(
      legacyLiveStart.toISOString(),
    );
    expect(new Date(r.endsAt).toISOString()).toBe(legacyLiveEnd.toISOString());
  });

  it('converts times saved before the fix without the shift', async () => {
    const r = await row('Legacy Old');
    expect(new Date(r.startsAt).toISOString()).toBe(
      legacyOldStart.toISOString(),
    );
    expect(new Date(r.endsAt).toISOString()).toBe(legacyOldEnd.toISOString());
  });

  it('keeps exactly the previously chosen pop-up on, and only it', async () => {
    expect((await row('Legacy Live')).enabled).toBe(true);
    expect((await row('Legacy Old')).enabled).toBe(false);
    expect((await row('Legacy No Dates')).enabled).toBe(false);
    expect((await row('Legacy Flagged')).enabled).toBe(false);
  });

  it('drops the old active_pop_up table (its foreign key blocked deletes)', async () => {
    const [{ present }] = await ds.query(
      `SELECT to_regclass('public.active_pop_up') IS NOT NULL AS present`,
    );
    expect(present).toBe(false);
  });

  it('is idempotent: running it again changes nothing', async () => {
    const before = await ds.query(
      'SELECT id, enabled, "startsAt", "endsAt" FROM pop_up ORDER BY id',
    );
    const { PopUpsService } = await import('src/Admin/pop-ups/pop-ups.service');
    await app.get(PopUpsService).migrateLegacyData();
    expect(
      await ds.query(
        'SELECT id, enabled, "startsAt", "endsAt" FROM pop_up ORDER BY id',
      ),
    ).toEqual(before);
  });

  it('leaves a stable schema: synchronize has nothing more to change on pop_up', async () => {
    const pending = await ds.driver.createSchemaBuilder().log();
    const touchingPopUp = pending.upQueries
      .map((q) => q.query)
      .filter((q) => /pop_up/i.test(q));
    expect(touchingPopUp).toEqual([]);
  });

  it('stores timestamptz columns', async () => {
    const cols = await ds.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'pop_up' AND column_name IN ('startsAt','endsAt')`,
    );
    expect(cols.map((c) => c.data_type)).toEqual([
      'timestamp with time zone',
      'timestamp with time zone',
    ]);
  });
});

describe('storefront', () => {
  it('GET /pop-ups/live shows the live pop-up, never cached', async () => {
    const res = await get('/admin/pop-ups/live');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.popUp.title).toBe('Legacy Live');
    expect(res.body.popUp.startsAt).toBe(legacyLiveStart.toISOString());
    expect(Date.parse(res.body.serverNow)).not.toBeNaN();
    expect(res.body.popUp).not.toHaveProperty('isActive');
  });

  it('the legacy route keeps the old shape with correct ISO times', async () => {
    const res = await get('/admin/view-active-pop-up');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      title: 'Legacy Live',
      isActive: true,
      startDate: legacyLiveStart.toISOString(),
      endDate: legacyLiveEnd.toISOString(),
    });
  });
});

describe('database rules (hold even for raw SQL)', () => {
  it('refuses two enabled pop-ups with overlapping windows', async () => {
    await expect(
      ds.query(
        `INSERT INTO pop_up (filename, title, enabled, "startsAt", "endsAt") VALUES ('x.jpg', 'Raw Overlap', true, now(), now() + interval '1 hour')`,
      ),
    ).rejects.toMatchObject({ driverError: { code: '23P01' } });
  });

  it('allows overlap while one of them is off', async () => {
    await ds.query(
      `INSERT INTO pop_up (filename, title, enabled, "startsAt", "endsAt") VALUES ('x.jpg', 'Raw Off', false, now(), now() + interval '1 hour')`,
    );
    await ds.query(`DELETE FROM pop_up WHERE title = 'Raw Off'`);
  });

  it('allows back-to-back windows (end == next start)', async () => {
    await ds.query(
      `INSERT INTO pop_up (filename, title, enabled, "startsAt", "endsAt") VALUES ('x.jpg', 'Raw Next', true, $1, $2)`,
      [legacyLiveEnd, new Date(legacyLiveEnd.getTime() + HOUR)],
    );
    await ds.query(`DELETE FROM pop_up WHERE title = 'Raw Next'`);
  });

  it('refuses an enabled pop-up without a valid window', async () => {
    await expect(
      ds.query(
        `INSERT INTO pop_up (filename, title, enabled, "startsAt", "endsAt") VALUES ('x.jpg', 'Raw Bad', true, now(), now())`,
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    await expect(
      ds.query(
        `INSERT INTO pop_up (filename, title, enabled) VALUES ('x.jpg', 'Raw Null', true)`,
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
  });
});

describe('permissions', () => {
  it('admin list: owner and content editor yes; order staff, customers and anonymous no', async () => {
    expect((await get('/admin/pop-ups', ownerToken)).status).toBe(200);
    expect((await get('/admin/pop-ups', editorToken)).status).toBe(200);
    expect((await get('/admin/pop-ups', orderStaffToken)).status).toBe(403);
    expect((await get('/admin/pop-ups', customerToken)).status).toBe(403);
    expect((await get('/admin/pop-ups')).status).toBe(401);
  });

  it('a refused upload never reaches the disk', async () => {
    const before = await popupFiles();
    const res = await send(
      'post',
      '/admin/pop-ups',
      customerToken,
      {
        title: 'Nope',
        startsAt: bdIso(dbNow),
        endsAt: bdIso(new Date(dbNow.getTime() + DAY)),
        enabled: 'false',
      },
      png,
    );
    expect(res.status).toBe(403);
    expect(await popupFiles()).toEqual(before);
  });

  it('the old routes are gone', async () => {
    expect((await get('/admin/view-all-pop-up')).status).toBe(404);
    expect(
      (
        await request(http)
          .put('/api/admin/update-active-pop-up/1')
          .set(auth(ownerToken))
      ).status,
    ).toBe(404);
  });
});

describe('create', () => {
  const later = () => ({
    startsAt: bdIso(new Date(legacyLiveEnd.getTime() + DAY)),
    endsAt: bdIso(new Date(legacyLiveEnd.getTime() + 5 * DAY)),
  });

  it('needs an image', async () => {
    const res = await send('post', '/admin/pop-ups', ownerToken, {
      title: 'No Image',
      ...later(),
      enabled: 'true',
    });
    expect(res.status).toBe(400);
    expect(res.body.fields.image).toBeTruthy();
  });

  it('refuses a fake image and deletes the upload', async () => {
    const before = await popupFiles();
    const res = await send(
      'post',
      '/admin/pop-ups',
      ownerToken,
      { title: 'Fake', ...later(), enabled: 'true' },
      {
        buf: Buffer.from('<html><script>alert(1)</script></html>'),
        name: 'evil.png',
        type: 'image/png',
      },
    );
    expect(res.status).toBe(400);
    expect(res.body.fields.image).toMatch(/not a real/);
    expect(await popupFiles()).toEqual(before);
  });

  it('refuses non-image types before saving anything', async () => {
    const before = await popupFiles();
    const res = await send(
      'post',
      '/admin/pop-ups',
      ownerToken,
      { title: 'Svg', ...later(), enabled: 'true' },
      {
        buf: Buffer.from('<svg/>'),
        name: 'x.svg',
        type: 'image/svg+xml',
      },
    );
    expect(res.status).toBe(400);
    expect(await popupFiles()).toEqual(before);
  });

  it('refuses times without a time zone, and deletes the upload', async () => {
    const before = await popupFiles();
    const res = await send(
      'post',
      '/admin/pop-ups',
      ownerToken,
      {
        title: 'Naive',
        startsAt: '2026-12-01T10:00',
        endsAt: '2026-12-02T10:00',
        enabled: 'true',
      },
      png,
    );
    expect(res.status).toBe(400);
    expect(res.body.fields.startsAt).toBeTruthy();
    expect(await popupFiles()).toEqual(before);
  });

  it('refuses overlapping the live pop-up, naming it, and deletes the upload', async () => {
    const before = await popupFiles();
    const res = await send(
      'post',
      '/admin/pop-ups',
      ownerToken,
      {
        title: 'Overlap',
        startsAt: bdIso(dbNow),
        endsAt: bdIso(new Date(dbNow.getTime() + DAY)),
        enabled: 'true',
      },
      png,
    );
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/"Legacy Live"/);
    expect(res.body.message).toMatch(/Bangladesh time/);
    expect(await popupFiles()).toEqual(before);
  });

  it('creates a scheduled pop-up with exact times and an image on disk', async () => {
    const times = later();
    const res = await send(
      'post',
      '/admin/pop-ups',
      ownerToken,
      {
        title: 'Winter Sale',
        url: '/categories/winter',
        ...times,
        enabled: 'true',
      },
      png,
    );
    expect(res.status).toBe(201);
    const p = res.body.popUp;
    expect(p).toMatchObject({
      title: 'Winter Sale',
      url: '/categories/winter',
      enabled: true,
      status: 'scheduled',
      version: 1,
    });
    expect(p.startsAt).toBe(new Date(times.startsAt).toISOString());
    expect(p.filename).toMatch(/^popup-\d+-[0-9a-f]{12}\.png$/);
    expect(await fileExists(p.filename)).toBe(true);
    createdFiles.push(p.filename);
  });

  it('refuses a duplicate title, ignoring case and spaces', async () => {
    const res = await send(
      'post',
      '/admin/pop-ups',
      ownerToken,
      { title: '  winter   SALE ', ...later(), enabled: 'false' },
      png,
    );
    expect(res.status).toBe(409);
    expect(res.body.fields.title).toBeTruthy();
  });

  it('allows an overlapping pop-up while it is off', async () => {
    const res = await send(
      'post',
      '/admin/pop-ups',
      ownerToken,
      {
        title: 'Draft Overlap',
        startsAt: bdIso(dbNow),
        endsAt: bdIso(new Date(dbNow.getTime() + DAY)),
        enabled: 'false',
      },
      jpg,
    );
    expect(res.status).toBe(201);
    expect(res.body.popUp.status).toBe('off');
    createdFiles.push(res.body.popUp.filename);
  });

  it('two overlapping saves at the same moment: exactly one wins', async () => {
    const start = new Date(legacyLiveEnd.getTime() + 30 * DAY);
    const form = (title: string) => ({
      title,
      startsAt: bdIso(start),
      endsAt: bdIso(new Date(start.getTime() + DAY)),
      enabled: 'true',
    });
    const results = await Promise.all([
      send('post', '/admin/pop-ups', ownerToken, form('Race A'), png),
      send('post', '/admin/pop-ups', ownerToken, form('Race B'), png),
      send('post', '/admin/pop-ups', editorToken, form('Race C'), png),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    const [{ count }] = await ds.query(
      `SELECT count(*)::int AS count FROM pop_up WHERE title LIKE 'Race %'`,
    );
    expect(count).toBe(1);
    // the losers' uploads were removed
    const winner = results.find((r) => r.status === 201)!.body.popUp.filename;
    createdFiles.push(winner);
    const raceFiles = (await popupFiles()).filter(
      (f) => !createdFiles.includes(f),
    );
    expect(raceFiles).toEqual([]);
  });
});

describe('edit, toggle, delete', () => {
  it('refuses a stale version (someone else saved first)', async () => {
    const r = await row('Winter Sale');
    const res = await send('put', `/admin/pop-ups/${r.id}`, ownerToken, {
      title: 'Winter Sale',
      startsAt: new Date(r.startsAt).toISOString(),
      endsAt: new Date(r.endsAt).toISOString(),
      enabled: 'true',
      version: String(r.version + 1),
    });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/Someone changed/);
    expect(res.body.code).toBe('stale_version');
  });

  it('edits text and times, keeps the image, bumps the version', async () => {
    const r = await row('Winter Sale');
    const newEnd = new Date(new Date(r.endsAt).getTime() + DAY);
    const res = await send('put', `/admin/pop-ups/${r.id}`, ownerToken, {
      title: 'Winter Sale 2',
      url: 'https://tahamsbd.com/sale',
      startsAt: new Date(r.startsAt).toISOString(),
      endsAt: bdIso(newEnd),
      enabled: 'true',
      version: String(r.version),
    });
    expect(res.status).toBe(200);
    expect(res.body.popUp).toMatchObject({
      title: 'Winter Sale 2',
      url: 'https://tahamsbd.com/sale',
      version: r.version + 1,
      filename: r.filename,
    });
    expect(res.body.popUp.endsAt).toBe(floorMinute(newEnd).toISOString());
  });

  it('replacing the image deletes the old file after saving', async () => {
    const r = await row('Winter Sale 2');
    const res = await send(
      'put',
      `/admin/pop-ups/${r.id}`,
      ownerToken,
      {
        title: 'Winter Sale 2',
        startsAt: new Date(r.startsAt).toISOString(),
        endsAt: new Date(r.endsAt).toISOString(),
        enabled: 'true',
        version: String(r.version),
      },
      jpg,
    );
    expect(res.status).toBe(200);
    createdFiles.push(res.body.popUp.filename);
    expect(res.body.popUp.filename).toMatch(/\.jpg$/);
    expect(await fileExists(res.body.popUp.filename)).toBe(true);
    expect(await fileExists(r.filename)).toBe(false);
  });

  it('a failed edit with a new image keeps the old image and deletes the new upload', async () => {
    const r = await row('Winter Sale 2');
    const before = await popupFiles();
    const res = await send(
      'put',
      `/admin/pop-ups/${r.id}`,
      ownerToken,
      {
        title: 'Winter Sale 2',
        startsAt: bdIso(dbNow),
        endsAt: bdIso(new Date(dbNow.getTime() + DAY)),
        enabled: 'true',
        version: String(r.version),
      },
      png,
    );
    expect(res.status).toBe(409); // overlaps Legacy Live
    expect(await popupFiles()).toEqual(before);
    expect(await fileExists(r.filename)).toBe(true);
  });

  it('a bad id with an image leaves no file behind', async () => {
    const before = await popupFiles();
    const res = await send(
      'put',
      '/admin/pop-ups/abc',
      ownerToken,
      { title: 'x' },
      png,
    );
    expect(res.status).toBe(400);
    expect(await popupFiles()).toEqual(before);
  });

  it('cannot turn on a pop-up that overlaps the live one', async () => {
    const r = await row('Draft Overlap');
    const res = await request(http)
      .patch(`/api/admin/pop-ups/${r.id}/enabled`)
      .set(auth(ownerToken))
      .send({ enabled: true, version: r.version });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/Legacy Live/);
  });

  it('cannot turn on a pop-up that has already ended', async () => {
    const r = await row('Legacy Old');
    const res = await request(http)
      .patch(`/api/admin/pop-ups/${r.id}/enabled`)
      .set(auth(ownerToken))
      .send({ enabled: true, version: r.version });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/ended on/);
  });

  it('turning the live one off takes it off the storefront immediately', async () => {
    const r = await row('Legacy Live');
    const res = await request(http)
      .patch(`/api/admin/pop-ups/${r.id}/enabled`)
      .set(auth(ownerToken))
      .send({ enabled: false, version: r.version });
    expect(res.status).toBe(200);
    expect(res.body.popUp.status).toBe('off');
    expect((await get('/admin/pop-ups/live')).body.popUp).toBeNull();
    expect((await get('/admin/view-active-pop-up')).body).toEqual({});
  });

  it('switches on exactly at the start time, by the database clock', async () => {
    const r = await row('Draft Overlap');
    // start 2 seconds from the database's now
    await ds.query(
      `UPDATE pop_up SET "startsAt" = now() + interval '2 seconds', "endsAt" = now() + interval '1 hour', enabled = true WHERE id = $1`,
      [r.id],
    );
    expect((await get('/admin/pop-ups/live')).body.popUp).toBeNull();
    const list = await get('/admin/pop-ups', ownerToken);
    expect(list.body.popUps.find((p) => p.id === r.id).status).toBe(
      'scheduled',
    );
    await new Promise((ok) => setTimeout(ok, 2500));
    expect((await get('/admin/pop-ups/live')).body.popUp?.id).toBe(r.id);
  });

  it('deletes a pop-up and its image; the old legacy one can be deleted too', async () => {
    const r = await row('Winter Sale 2');
    const res = await request(http)
      .delete(`/api/admin/pop-ups/${r.id}`)
      .set(auth(ownerToken));
    expect(res.status).toBe(200);
    expect(await row('Winter Sale 2')).toBeUndefined();
    expect(await fileExists(r.filename)).toBe(false);

    const legacy = await row('Legacy Live');
    expect(
      (
        await request(http)
          .delete(`/api/admin/pop-ups/${legacy.id}`)
          .set(auth(ownerToken))
      ).status,
    ).toBe(200);
    expect(
      (
        await request(http)
          .delete(`/api/admin/pop-ups/${legacy.id}`)
          .set(auth(ownerToken))
      ).status,
    ).toBe(404);
  });

  it('records named audit rows', async () => {
    const rows = await ds.query(
      `SELECT action, success FROM audit_logs WHERE action LIKE 'pop_up.%' ORDER BY id`,
    );
    const actions = rows.filter((x) => x.success).map((x) => x.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'pop_up.create',
        'pop_up.update',
        'pop_up.disable',
        'pop_up.delete',
      ]),
    );
  });
});
