/* Home-page photo slider ("hero slides") end to end, against a THROWAWAY
 * Postgres database: first-boot slide, live list, permissions, uploads (files
 * cleaned up on every failure / replace / delete), the 8-slide limit,
 * versions, reordering and audit rows.
 *
 * Database: <DB_NAME from .env>_hero_e2e (or HERO_E2E_DB_NAME). Created if
 * missing and WIPED at the start of every run. Refuses names that don't end
 * in _e2e / _test and non-local hosts (unless HERO_E2E_ALLOW_REMOTE=1).
 *
 *   npm run test:hero-slides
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

const envFile = dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.HERO_E2E_DB_NAME || `${BASE_DB}_hero_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB)) throw new Error(`Refusing to run: "${TEST_DB}" must end in _e2e or _test`);
if (TEST_DB === BASE_DB) throw new Error('Refusing to run: test database equals the app database');
if (!['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST)) && process.env.HERO_E2E_ALLOW_REMOTE !== '1') {
  throw new Error(`Refusing to run against non-local DB host "${DB_HOST}"`);
}
process.env.DB_NAME = TEST_DB; // before AppModule is imported

const pgConfig = (database: string) => ({ host: DB_HOST, port: DB_PORT, user: DB_USERNAME, password: DB_PASSWORD, database });
const UPLOADS = join(process.cwd(), 'uploads');
const PASSWORD = 'E2e-Hero-Pass-2026';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
type Img = { buf: Buffer; name: string; type: string };
const png: Img = { buf: PNG, name: 'wide.png', type: 'image/png' };
const jpg: Img = { buf: JPG, name: 'tall.jpg', type: 'image/jpeg' };
const fake: Img = { buf: Buffer.from('<html><script>alert(1)</script></html>'), name: 'evil.png', type: 'image/png' };

let app: INestApplication;
let ds: DataSource;
let http: any;
let ownerToken: string;
let editorToken: string;
let orderStaffToken: string;
let customerToken: string;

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

const auth = (token?: string) => (token ? { Authorization: `Bearer ${token}` } : {});
const get = (path: string, token?: string) => request(http).get(`/api${path}`).set(auth(token));

type Form = Record<string, string | undefined>;
const send = (
  method: 'post' | 'put',
  path: string,
  token: string,
  form: Form,
  images: { desktopImage?: Img; mobileImage?: Img } = {},
) => {
  let r = request(http)[method](`/api${path}`).set(auth(token));
  for (const [k, v] of Object.entries(form)) if (v !== undefined) r = r.field(k, v);
  for (const [field, img] of Object.entries(images)) {
    if (img) r = r.attach(field, img.buf, { filename: img.name, contentType: img.type });
  }
  return r;
};
const patch = (path: string, token: string, body: object) =>
  request(http).patch(`/api${path}`).set(auth(token)).send(body);
const put = (path: string, token: string, body: object) =>
  request(http).put(`/api${path}`).set(auth(token)).send(body);
const del = (path: string, token: string) => request(http).delete(`/api${path}`).set(auth(token));

const heroFiles = async () =>
  (await fs.readdir(UPLOADS).catch(() => [] as string[])).filter((f) => f.startsWith('hero-')).sort();
const fileExists = (name: string) => fs.access(join(UPLOADS, name)).then(() => true, () => false);
let filesBefore: string[] = [];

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

const slideRow = async (id: number) =>
  (await ds.query('SELECT * FROM hero_slide WHERE id = $1', [id]))[0];
const minimal = (extra: Form = {}): Form => ({ alt: 'A photo', enabled: 'true', ...extra });

beforeAll(async () => {
  await fs.mkdir(UPLOADS, { recursive: true });
  filesBefore = await heroFiles();
  await resetTestDatabase();
  const { AppModule } = await import('src/app.module');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ logger: ['error', 'warn'] });
  app.setGlobalPrefix('api');
  await app.init(); // synchronize + first slide (onApplicationBootstrap)
  http = app.getHttpServer();
  ds = app.get(DataSource);
  const [{ current_database }] = await ds.query('SELECT current_database()');
  if (current_database !== TEST_DB) throw new Error(`Connected to ${current_database}, expected ${TEST_DB}`);

  const roles = await ds.query('SELECT id, key FROM roles WHERE key IS NOT NULL');
  const roleId = (key: string) => roles.find((r) => r.key === key).id;
  await insertUser('owner@hero.e2e', 'admin', roleId(OWNER_ROLE_KEY));
  await insertUser('editor@hero.e2e', 'admin', roleId('content_editor'));
  await insertUser('orders@hero.e2e', 'admin', roleId('order_staff'));
  await insertUser('customer@hero.e2e');
  ownerToken = await signin('owner@hero.e2e');
  editorToken = await signin('editor@hero.e2e');
  orderStaffToken = await signin('orders@hero.e2e');
  customerToken = await signin('customer@hero.e2e');
});

afterAll(async () => {
  // only the files this run made
  for (const f of await heroFiles()) if (!filesBefore.includes(f)) await fs.unlink(join(UPLOADS, f)).catch(() => undefined);
  await app?.close();
});

/* ------------------------------------------------------------------ */

describe('first boot', () => {
  it("turns today's cover into slide 1, with the Customize Now button", async () => {
    const res = await get('/admin/hero-slides/live');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.slides).toHaveLength(1);
    expect(res.body.slides[0]).toMatchObject({
      desktopImage: '/cover-photos/Tahams-Winter-Cover.jpg',
      mobileImage: null,
      textPosition: 'left',
      textColour: 'light',
      buttons: [
        { text: 'Customize Now', url: '/customize-tee' },
        { text: 'View Collection', url: '/#new-arrival' },
      ],
    });
    expect(res.body.slides[0].alt).toBeTruthy();
    expect(res.body.slides[0]).not.toHaveProperty('enabled');
  });

  it('runs once: again does nothing, and deleting every slide does not bring it back', async () => {
    const { HeroSlidesService } = await import('src/Admin/hero-slides/hero-slides.service');
    const service = app.get(HeroSlidesService);
    expect(await service.createFirstSlide()).toBeNull();
    const [first] = (await get('/admin/hero-slides', ownerToken)).body.slides;
    expect((await del(`/admin/hero-slides/${first.id}`, ownerToken)).status).toBe(200);
    expect(await service.createFirstSlide()).toBeNull();
    expect((await get('/admin/hero-slides/live')).body.slides).toEqual([]);
  });

  it('leaves a stable schema: synchronize has nothing more to change on hero_slide', async () => {
    const pending = await ds.driver.createSchemaBuilder().log();
    expect(pending.upQueries.map((q) => q.query).filter((q) => /hero_slide/i.test(q))).toEqual([]);
  });
});

describe('permissions', () => {
  it('admin list: owner and content editor yes; order staff, customers and anonymous no', async () => {
    expect((await get('/admin/hero-slides', ownerToken)).status).toBe(200);
    expect((await get('/admin/hero-slides', editorToken)).status).toBe(200);
    expect((await get('/admin/hero-slides', orderStaffToken)).status).toBe(403);
    expect((await get('/admin/hero-slides', customerToken)).status).toBe(403);
    expect((await get('/admin/hero-slides')).status).toBe(401);
  });

  it('a refused upload never reaches the disk', async () => {
    const before = await heroFiles();
    const res = await send('post', '/admin/hero-slides', customerToken, minimal(), { desktopImage: png, mobileImage: jpg });
    expect(res.status).toBe(403);
    expect((await put('/admin/hero-slides/order', orderStaffToken, { ids: [] })).status).toBe(403);
    expect(await heroFiles()).toEqual(before);
  });
});

describe('create', () => {
  it('needs a computer photo', async () => {
    const res = await send('post', '/admin/hero-slides', ownerToken, minimal());
    expect(res.status).toBe(400);
    expect(res.body.fields.desktopImage).toBeTruthy();
  });

  it('only a phone photo: refused, and the upload is deleted', async () => {
    const before = await heroFiles();
    const res = await send('post', '/admin/hero-slides', ownerToken, minimal(), { mobileImage: jpg });
    expect(res.status).toBe(400);
    expect(await heroFiles()).toEqual(before);
  });

  it('refuses a fake image and deletes BOTH uploads', async () => {
    const before = await heroFiles();
    const res = await send('post', '/admin/hero-slides', ownerToken, minimal(), { desktopImage: png, mobileImage: fake });
    expect(res.status).toBe(400);
    expect(res.body.fields.mobileImage).toMatch(/not a real/);
    expect(await heroFiles()).toEqual(before);
  });

  it('refuses non-image types before saving anything', async () => {
    const before = await heroFiles();
    const res = await send('post', '/admin/hero-slides', ownerToken, minimal(), {
      desktopImage: { buf: Buffer.from('<svg/>'), name: 'x.svg', type: 'image/svg+xml' },
    });
    expect(res.status).toBe(400);
    expect(await heroFiles()).toEqual(before);
  });

  it('bad text: field errors, and the uploads are deleted', async () => {
    const before = await heroFiles();
    const three = JSON.stringify([1, 2, 3].map((n) => ({ text: `B${n}`, url: '/x' })));
    let res = await send('post', '/admin/hero-slides', ownerToken, minimal({ buttons: three }), { desktopImage: png });
    expect(res.status).toBe(400);
    expect(res.body.fields.buttons).toMatch(/at most 2/);
    res = await send('post', '/admin/hero-slides', ownerToken, minimal({ alt: '' }), { desktopImage: png, mobileImage: jpg });
    expect(res.body.fields.alt).toBeTruthy();
    res = await send(
      'post', '/admin/hero-slides', ownerToken,
      minimal({ buttons: JSON.stringify([{ text: 'Go', url: '/a' }]), slideUrl: '/b' }),
      { desktopImage: png },
    );
    expect(res.body.fields.slideUrl).toMatch(/not both/);
    res = await send('post', '/admin/hero-slides', ownerToken, minimal({ slideUrl: 'javascript:alert(1)' }), { desktopImage: png });
    expect(res.body.fields.slideUrl).toBeTruthy();
    expect(await heroFiles()).toEqual(before);
  });

  it('creates a full slide with both photos, last in the order', async () => {
    const res = await send(
      'post', '/admin/hero-slides', ownerToken,
      {
        alt: 'Men in winter hoodies',
        eyebrow: 'Winter 26',
        heading: 'Warm. Simple. Yours.',
        subheading: 'Hoodies and full sleeves for the cold days.',
        buttons: JSON.stringify([{ text: 'Shop Men', url: '/categories/men' }, { text: 'Customize Now', url: '/customize-tee' }]),
        textPosition: 'center',
        textColour: 'dark',
        enabled: 'true',
      },
      { desktopImage: png, mobileImage: jpg },
    );
    expect(res.status).toBe(201);
    const s = res.body.slide;
    expect(s).toMatchObject({ heading: 'Warm. Simple. Yours.', textPosition: 'center', textColour: 'dark', enabled: true, version: 1 });
    expect(s.desktopImage).toMatch(/^hero-\d+-[0-9a-f]{12}\.png$/);
    expect(s.mobileImage).toMatch(/^hero-\d+-[0-9a-f]{12}\.jpg$/);
    expect(await fileExists(s.desktopImage)).toBe(true);
    expect(await fileExists(s.mobileImage)).toBe(true);
    expect((await get('/admin/hero-slides/live')).body.slides.map((x) => x.id)).toEqual([s.id]);
  });

  it('a PNG sent as .jpg is stored as .png (served with the right type)', async () => {
    const res = await send('post', '/admin/hero-slides', editorToken, minimal({ enabled: 'false' }), {
      desktopImage: { buf: PNG, name: 'photo.jpg', type: 'image/jpeg' },
    });
    expect(res.status).toBe(201);
    expect(res.body.slide.desktopImage).toMatch(/\.png$/);
    expect(await fileExists(res.body.slide.desktopImage)).toBe(true);
    expect((await get(`/admin/getimage/${res.body.slide.desktopImage}`)).headers['content-type']).toMatch(/image\/png/);
  });
});

describe('at most 8 slides on', () => {
  it('the 9th slide that is on is refused (files deleted); off is fine; turning on is refused', async () => {
    const live = async () => (await get('/admin/hero-slides/live')).body.slides.length;
    while ((await live()) < 8) {
      const r = await send('post', '/admin/hero-slides', ownerToken, minimal({ alt: `Filler ${await live()}` }), { desktopImage: png });
      expect(r.status).toBe(201);
    }
    const before = await heroFiles();
    const ninth = await send('post', '/admin/hero-slides', ownerToken, minimal({ alt: 'Ninth' }), { desktopImage: png, mobileImage: jpg });
    expect(ninth.status).toBe(409);
    expect(ninth.body.message).toMatch(/8 slides/);
    expect(await heroFiles()).toEqual(before);

    const off = await send('post', '/admin/hero-slides', ownerToken, minimal({ alt: 'Ninth', enabled: 'false' }), { desktopImage: png });
    expect(off.status).toBe(201);
    const on = await patch(`/admin/hero-slides/${off.body.slide.id}/enabled`, ownerToken, { enabled: true, version: 1 });
    expect(on.status).toBe(409);
    const edit = await send('put', `/admin/hero-slides/${off.body.slide.id}`, ownerToken, minimal({ alt: 'Ninth', version: '1' }));
    expect(edit.status).toBe(409);
    expect(await live()).toBe(8);
  });

  it('two "turn on" requests at the same moment: never more than 8', async () => {
    const list = (await get('/admin/hero-slides', ownerToken)).body.slides;
    const onOnes = list.filter((s) => s.enabled);
    // make room for exactly one
    const first = onOnes[onOnes.length - 1];
    expect((await patch(`/admin/hero-slides/${first.id}/enabled`, ownerToken, { enabled: false, version: first.version })).status).toBe(200);
    const offOnes = (await get('/admin/hero-slides', ownerToken)).body.slides.filter((s) => !s.enabled).slice(0, 2);
    expect(offOnes).toHaveLength(2);
    const results = await Promise.all(
      offOnes.map((s) => patch(`/admin/hero-slides/${s.id}/enabled`, ownerToken, { enabled: true, version: s.version })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await get('/admin/hero-slides/live')).body.slides).toHaveLength(8);
  });
});

describe('edit', () => {
  let id: number;
  beforeAll(async () => {
    const res = await send('post', '/admin/hero-slides', ownerToken, minimal({ alt: 'Editable', enabled: 'false' }), {
      desktopImage: png,
      mobileImage: jpg,
    });
    id = res.body.slide.id;
  });

  it('refuses a stale version', async () => {
    const r = await slideRow(id);
    const res = await send('put', `/admin/hero-slides/${id}`, ownerToken, minimal({ enabled: 'false', version: String(r.version + 1) }));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('stale_version');
  });

  it('edits text, keeps both photos, bumps the version', async () => {
    const r = await slideRow(id);
    const res = await send('put', `/admin/hero-slides/${id}`, ownerToken, {
      alt: 'Edited',
      heading: 'New heading',
      slideUrl: '/categories/winter',
      enabled: 'false',
      version: String(r.version),
    });
    expect(res.status).toBe(200);
    expect(res.body.slide).toMatchObject({
      alt: 'Edited', heading: 'New heading', slideUrl: '/categories/winter', buttons: [],
      desktopImage: r.desktopImage, mobileImage: r.mobileImage, version: r.version + 1,
    });
  });

  it('replacing the computer photo deletes the old file after saving', async () => {
    const r = await slideRow(id);
    const res = await send('put', `/admin/hero-slides/${id}`, ownerToken, minimal({ alt: 'Edited', enabled: 'false', version: String(r.version) }), {
      desktopImage: jpg,
    });
    expect(res.status).toBe(200);
    expect(res.body.slide.desktopImage).toMatch(/\.jpg$/);
    expect(await fileExists(res.body.slide.desktopImage)).toBe(true);
    expect(await fileExists(r.desktopImage)).toBe(false);
    expect(res.body.slide.mobileImage).toBe(r.mobileImage);
  });

  it('remove-phone-photo plus a new phone photo is refused (upload deleted)', async () => {
    const r = await slideRow(id);
    const before = await heroFiles();
    const res = await send(
      'put', `/admin/hero-slides/${id}`, ownerToken,
      minimal({ enabled: 'false', version: String(r.version), removeMobileImage: 'true' }),
      { mobileImage: jpg },
    );
    expect(res.status).toBe(400);
    expect(await heroFiles()).toEqual(before);
  });

  it('removing the phone photo deletes its file', async () => {
    const r = await slideRow(id);
    const res = await send('put', `/admin/hero-slides/${id}`, ownerToken, minimal({ enabled: 'false', version: String(r.version), removeMobileImage: 'true' }));
    expect(res.status).toBe(200);
    expect(res.body.slide.mobileImage).toBeNull();
    expect(await fileExists(r.mobileImage)).toBe(false);
  });

  it('a failed edit with a new photo keeps the old one and deletes the new upload', async () => {
    const r = await slideRow(id);
    const before = await heroFiles();
    const res = await send('put', `/admin/hero-slides/${id}`, ownerToken, minimal({ alt: '', enabled: 'false', version: String(r.version) }), {
      desktopImage: png,
    });
    expect(res.status).toBe(400);
    expect(await heroFiles()).toEqual(before);
    expect(await fileExists(r.desktopImage)).toBe(true);
  });

  it('a bad id with photos leaves no file behind', async () => {
    const before = await heroFiles();
    const res = await send('put', '/admin/hero-slides/abc', ownerToken, minimal(), { desktopImage: png });
    expect(res.status).toBe(400);
    expect(await heroFiles()).toEqual(before);
  });
});

describe('reorder', () => {
  it('sets the new order; the storefront follows; versions unchanged', async () => {
    const list = (await get('/admin/hero-slides', ownerToken)).body.slides;
    const ids = list.map((s) => s.id).reverse();
    const res = await put('/admin/hero-slides/order', ownerToken, { ids });
    expect(res.status).toBe(200);
    expect(res.body.slides.map((s) => s.id)).toEqual(ids);
    const liveIds = (await get('/admin/hero-slides/live')).body.slides.map((s) => s.id);
    expect(liveIds).toEqual(ids.filter((x) => list.find((s) => s.id === x).enabled));
    const after = (await get('/admin/hero-slides', ownerToken)).body.slides;
    for (const s of after) expect(s.version).toBe(list.find((x) => x.id === s.id).version);
  });

  it('a stale order (slide missing) is a 409', async () => {
    const list = (await get('/admin/hero-slides', ownerToken)).body.slides;
    const res = await put('/admin/hero-slides/order', ownerToken, { ids: list.slice(1).map((s) => s.id) });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('stale_order');
  });

  it('junk is a 400', async () => {
    expect((await put('/admin/hero-slides/order', ownerToken, { ids: 'x' })).status).toBe(400);
  });
});

describe('delete', () => {
  it('deletes a slide and its photos; then 404', async () => {
    const res = await send('post', '/admin/hero-slides', ownerToken, minimal({ alt: 'Doomed', enabled: 'false' }), { desktopImage: png, mobileImage: jpg });
    const s = res.body.slide;
    expect((await del(`/admin/hero-slides/${s.id}`, ownerToken)).status).toBe(200);
    expect(await slideRow(s.id)).toBeUndefined();
    expect(await fileExists(s.desktopImage)).toBe(false);
    expect(await fileExists(s.mobileImage)).toBe(false);
    expect((await del(`/admin/hero-slides/${s.id}`, ownerToken)).status).toBe(404);
  });

  it('records named audit rows', async () => {
    const rows = await ds.query(`SELECT action FROM audit_logs WHERE action LIKE 'hero_slide.%' AND success`);
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['hero_slide.create', 'hero_slide.update', 'hero_slide.enable', 'hero_slide.disable', 'hero_slide.reorder', 'hero_slide.delete']),
    );
  });
});
