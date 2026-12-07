/* Image uploads end to end, against a THROWAWAY Postgres database.
 *
 * Boots the real app (real guards, real logins) and sends real image files to
 * EVERY route that accepts an upload, checking that:
 *   - any real JPG / PNG / WebP / GIF is accepted whatever its name says
 *     (".PNG", ".jfif", no extension, wrong extension, generic content type)
 *     and is stored under a clean name whose extension matches its real type
 *   - anything else (fake image, HEIC, HTML, too big, wrong field, too many,
 *     missing) is refused with a clear message and leaves NO file behind
 *   - permissions still run before any file is written
 *   - served uploads can never run scripts (CSP sandbox)
 * Also: the product list filter (used to run ?filter= as raw SQL).
 *
 * Database: <DB_NAME from .env>_uploads_e2e (or UPLOADS_E2E_DB_NAME). Created
 * if missing and WIPED at the start of every run. Refuses names that don't end
 * in _e2e / _test and non-local hosts (unless UPLOADS_E2E_ALLOW_REMOTE=1).
 * Files it writes to ./uploads are removed at the end.
 *
 *   npm run test:uploads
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
import * as sharp from 'sharp';
import { OWNER_ROLE_KEY } from 'src/Rbac/permissions';

jest.setTimeout(5 * 60 * 1000);

const envFile =
  dotenv.config({ path: join(__dirname, '..', '.env') }).parsed || {};
const DB_HOST = process.env.DB_HOST || envFile.DB_HOST;
const DB_PORT = Number(process.env.DB_PORT || envFile.DB_PORT || 5432);
const DB_USERNAME = process.env.DB_USERNAME || envFile.DB_USERNAME;
const DB_PASSWORD = process.env.DB_PASSWORD || envFile.DB_PASSWORD;
const BASE_DB = envFile.DB_NAME || process.env.DB_NAME || 'tahams';
const TEST_DB = process.env.UPLOADS_E2E_DB_NAME || `${BASE_DB}_uploads_e2e`;

if (!/(_e2e|_test)$/i.test(TEST_DB))
  throw new Error(`Refusing to run: "${TEST_DB}" must end in _e2e or _test`);
if (TEST_DB === BASE_DB)
  throw new Error('Refusing to run: test database equals the app database');
if (
  !['localhost', '127.0.0.1', '::1'].includes(String(DB_HOST)) &&
  process.env.UPLOADS_E2E_ALLOW_REMOTE !== '1'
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
const WATCHED_DIRS = [UPLOADS, join(UPLOADS, 'thumb'), join(UPLOADS, 'side-thumb')];
const PASSWORD = 'E2e-Uploads-Pass-2026';

let app: INestApplication;
let ds: DataSource;
let http: any;
let ownerToken: string;
let editorToken: string;
let customerToken: string;
let adminService: any;
let before: Map<string, Set<string>>;

type Img = { buf: Buffer; name: string; type: string };
const IMG: Record<string, Buffer> = {};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

async function listDir(dir: string) {
  return new Set(await fs.readdir(dir).catch(() => [] as string[]));
}
async function snapshot() {
  const map = new Map<string, Set<string>>();
  for (const dir of WATCHED_DIRS) map.set(dir, await listDir(dir));
  return map;
}
// Files (not folders) created in ./uploads since `since`.
async function newFiles(since: Map<string, Set<string>>, dir = UPLOADS) {
  const now = await listDir(dir);
  const out: string[] = [];
  for (const name of now) {
    if (since.get(dir).has(name)) continue;
    if ((await fs.stat(join(dir, name))).isFile()) out.push(name);
  }
  return out.sort();
}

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

const auth = (token?: string) =>
  token ? { Authorization: `Bearer ${token}` } : {};

function send(
  method: 'post' | 'put' | 'patch',
  path: string,
  token: string | undefined,
  field: string,
  files: Img[],
  fields: Record<string, string> = {},
) {
  let r = request(http)[method](`/api${path}`).set(auth(token));
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  for (const f of files)
    r = r.attach(field, f.buf, { filename: f.name, contentType: f.type });
  return r;
}

const ext = (name: string) => (name.match(/\.[^.]+$/) || [''])[0];
const isCleanName = (name: string) => /^[a-z0-9-]+-\d{13}-[0-9a-f]{8}\.(jpg|png|webp|gif)$/.test(name);

/* ------------------------------------------------------------------ */
/* setup                                                               */
/* ------------------------------------------------------------------ */

beforeAll(async () => {
  await fs.mkdir(UPLOADS, { recursive: true });
  before = await snapshot();

  const base = sharp({ create: { width: 64, height: 48, channels: 3, background: '#c0392b' } });
  IMG.jpg = await base.clone().jpeg().toBuffer();
  IMG.png = await base.clone().png().toBuffer();
  IMG.webp = await base.clone().webp().toBuffer();
  IMG.gif = await base.clone().gif().toBuffer();
  // An iPhone HEIC starts with an ISO-BMFF "ftyp" box with a heic brand.
  IMG.heic = Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from('ftypheic', 'latin1'),
    Buffer.alloc(64, 0),
  ]);
  IMG.text = Buffer.from('definitely not an image\n'.repeat(4));
  IMG.html = Buffer.from('<html><script>alert(document.domain)</script></html>');
  IMG.big = Buffer.concat([IMG.png, Buffer.alloc(200 * 1024, 7)]); // valid PNG head, 200 KB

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

  const { AdminService } = await import('src/Admin/Services/admin.service');
  adminService = app.get(AdminService);

  const roles = await ds.query('SELECT id, key FROM roles WHERE key IS NOT NULL');
  const roleId = (key: string) => roles.find((r) => r.key === key).id;
  await insertUser('owner@uploads.e2e', 'admin', roleId(OWNER_ROLE_KEY));
  await insertUser('editor@uploads.e2e', 'admin', roleId('content_editor'));
  await insertUser('customer@uploads.e2e');
  ownerToken = await signin('owner@uploads.e2e');
  editorToken = await signin('editor@uploads.e2e');
  customerToken = await signin('customer@uploads.e2e');
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  sharp.cache(false); // sharp keeps read files open on Windows; release them first
  for (const dir of WATCHED_DIRS)
    for (const name of await newFiles(before, dir))
      await fs.unlink(join(dir, name)).catch(() => undefined);
  await app?.close();
});

/* ------------------------------------------------------------------ */
/* every route                                                         */
/* ------------------------------------------------------------------ */

// What each route hands the service, so the test can read the stored name.
type Route = {
  name: string;
  method: 'post' | 'put' | 'patch';
  path: string;
  field: string;
  token: () => string | undefined;
  mock: string; // AdminService method replaced for the route-matrix tests
  stored: (args: any[]) => string; // the stored filename from the mock's args
  required: boolean;
  maxBytes?: number;
};

const ROUTES: Route[] = [
  { name: 'update product', method: 'put', path: '/admin/update-product/1', field: 'filename', token: () => editorToken, mock: 'updateProduct', stored: (a) => a[2].filename, required: false },
  { name: 'size chart', method: 'put', path: '/admin/update-sub-sub-category/1', field: 'myFile', token: () => editorToken, mock: 'updateSubSubCategory', stored: (a) => a[1], required: true },
  { name: 'category image', method: 'post', path: '/admin/changeCategoryImage/1', field: 'filename', token: () => editorToken, mock: 'changeCategoryImage', stored: (a) => a[1], required: true },
  { name: 'add banner', method: 'post', path: '/admin/add-banner', field: 'filename', token: () => editorToken, mock: 'addBanner', stored: (a) => a[0].filename, required: true, maxBytes: 160000 },
  { name: 'banner image', method: 'post', path: '/admin/changeBannerImage/1', field: 'filename', token: () => editorToken, mock: 'changeBannerImage', stored: (a) => a[1], required: true },
  { name: 'add new arrival', method: 'post', path: '/admin/add-new-arrivals', field: 'filename', token: () => editorToken, mock: 'addNewArrivals', stored: (a) => a[0].filename, required: true },
  { name: 'edit new arrival', method: 'patch', path: '/admin/update-new-arrival/1', field: 'filename', token: () => editorToken, mock: 'updateNewArrival', stored: (a) => a[2], required: false },
  { name: 'product pictures (edit)', method: 'post', path: '/admin/update-product-pictures', field: 'myfiles', token: () => editorToken, mock: 'updateProductPictures', stored: (a) => a[0].filenames[0], required: false },
  // the new product form (every colour and size in one form)
  { name: 'new form: add product', method: 'post', path: '/admin/products', field: 'myfile', token: () => editorToken, mock: 'createProductWithVariants', stored: (a) => a[1], required: true },
  { name: 'new form: edit product', method: 'put', path: '/admin/products/1', field: 'filename', token: () => editorToken, mock: 'updateProductWithVariants', stored: (a) => a[2].filename, required: false },
  { name: 'new form: colour photos', method: 'post', path: '/admin/products/1/pictures', field: 'myfiles', token: () => editorToken, mock: 'addProductPicturesFor', stored: (a) => a[2][0], required: true },
  { name: 'payment screenshot (public)', method: 'post', path: '/admin/add-payment', field: 'screenshot', token: () => undefined, mock: 'addPaymentInfo', stored: (a) => a[0].screenshot, required: false },
  { name: 'customize preview (public)', method: 'post', path: '/admin/send-customize-tee-request', field: 'previewImage', token: () => undefined, mock: 'handleDesignRequest', stored: (a) => a[0].previewImage, required: true },
  { name: 'customize image (public)', method: 'post', path: '/admin/customized-image-element/1', field: 'image', token: () => undefined, mock: 'handleCustomImageElement', stored: (a) => a[0].filename, required: true },
  { name: 'admin profile', method: 'put', path: '/admin/updateProfile', field: 'filename', token: () => ownerToken, mock: 'updateAdmin', stored: () => null, required: true, maxBytes: 160000 },
];

// Real images under awkward names: all must be accepted.
const ACCEPTED: { label: string; file: () => Img; real: string }[] = [
  { label: 'uppercase .PNG', file: () => ({ buf: IMG.png, name: 'IMG_1.PNG', type: 'image/png' }), real: '.png' },
  { label: '.jfif', file: () => ({ buf: IMG.jpg, name: 'photo.jfif', type: 'image/jpeg' }), real: '.jpg' },
  { label: '.JPEG with spaces', file: () => ({ buf: IMG.jpg, name: 'My Photo (1).JPEG', type: 'image/jpeg' }), real: '.jpg' },
  { label: 'no extension', file: () => ({ buf: IMG.png, name: 'screenshot', type: 'image/png' }), real: '.png' },
  { label: 'generic type, .JPG name', file: () => ({ buf: IMG.jpg, name: 'DSC0001.JPG', type: 'application/octet-stream' }), real: '.jpg' },
  { label: 'PNG named .jpg', file: () => ({ buf: IMG.png, name: 'really-a-png.jpg', type: 'image/jpeg' }), real: '.png' },
  { label: '.webp', file: () => ({ buf: IMG.webp, name: 'a.webp', type: 'image/webp' }), real: '.webp' },
  { label: '.gif', file: () => ({ buf: IMG.gif, name: 'a.GIF', type: 'image/gif' }), real: '.gif' },
];

// Must be refused with a readable message and leave nothing on disk.
const REFUSED: { label: string; file: () => Img; status: number; message: RegExp }[] = [
  { label: 'text file named .png', file: () => ({ buf: IMG.text, name: 'fake.png', type: 'image/png' }), status: 400, message: /not a supported image.*JPG, PNG, WebP or GIF/ },
  { label: 'HEIC by name', file: () => ({ buf: IMG.heic, name: 'IMG_0001.HEIC', type: 'image/heic' }), status: 400, message: /HEIC/ },
  { label: 'HEIC renamed .jpg', file: () => ({ buf: IMG.heic, name: 'IMG_0001.jpg', type: 'image/jpeg' }), status: 400, message: /HEIC/ },
  { label: 'HTML page', file: () => ({ buf: IMG.html, name: 'x.html', type: 'text/html' }), status: 400, message: /not a supported image/ },
  { label: 'HTML page named .png', file: () => ({ buf: IMG.html, name: 'x.png', type: 'image/png' }), status: 400, message: /not a supported image/ },
  { label: 'empty file', file: () => ({ buf: Buffer.alloc(0), name: 'empty.jpg', type: 'image/jpeg' }), status: 400, message: /not a supported image/ },
];

describe.each(ROUTES)('$name ($method $path)', (route) => {
  const mockService = () =>
    jest.spyOn(adminService, route.mock).mockResolvedValue({ ok: true } as never);

  it.each(ACCEPTED)('accepts $label', async ({ file, real }) => {
    const spy = mockService();
    const snap = await snapshot();
    const res = await send(route.method, route.path, route.token(), route.field, [file()]);
    expect(res.status).toBeLessThan(300);
    expect(spy).toHaveBeenCalledTimes(1);

    const created = await newFiles(snap);
    expect(created).toHaveLength(1);
    const [name] = created;
    expect(isCleanName(name)).toBe(true);
    expect(ext(name)).toBe(real);
    if (route.stored(spy.mock.calls[0]) !== null) {
      expect(route.stored(spy.mock.calls[0])).toBe(name);
    }
    // stored bytes are the uploaded bytes
    expect((await fs.readFile(join(UPLOADS, name))).equals(file().buf)).toBe(true);
  });

  it.each(REFUSED)('refuses $label and keeps nothing', async ({ file, status, message }) => {
    const spy = mockService();
    const snap = await snapshot();
    const res = await send(route.method, route.path, route.token(), route.field, [file()]);
    expect(res.status).toBe(status);
    expect(res.body.message).toMatch(message);
    expect(spy).not.toHaveBeenCalled();
    expect(await newFiles(snap)).toEqual([]);
  });

  it('names the wrong field instead of a bare "Unexpected field"', async () => {
    const spy = mockService();
    const snap = await snapshot();
    const res = await send(route.method, route.path, route.token(), 'wrongName', [
      { buf: IMG.png, name: 'a.png', type: 'image/png' },
    ]);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(
      `Unexpected file field "wrongName". This endpoint expects the image in "${route.field}".`,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(await newFiles(snap)).toEqual([]);
  });

  if (route.required) {
    it('asks for an image when none is sent', async () => {
      const spy = mockService();
      const res = await send(route.method, route.path, route.token(), route.field, [], { note: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Please choose (an|at least one) image/);
      expect(spy).not.toHaveBeenCalled();
    });
  }

  if (route.maxBytes) {
    it(`refuses files over ${route.maxBytes} bytes with the limit in the message`, async () => {
      const spy = mockService();
      const snap = await snapshot();
      const res = await send(route.method, route.path, route.token(), route.field, [
        { buf: IMG.big, name: 'big.png', type: 'image/png' },
      ]);
      expect(res.status).toBe(413);
      expect(res.body.message).toMatch(/too large\. The limit is \d+ KB/);
      expect(spy).not.toHaveBeenCalled();
      expect(await newFiles(snap)).toEqual([]);
    });
  }
});

/* ------------------------------------------------------------------ */
/* the real product flow, as the content editor uses it                */
/* ------------------------------------------------------------------ */

describe('add product as a content editor (real service, real thumbnails)', () => {
  const productForm = (name: string) => ({
    name,
    serialNo: '1001',
    note: '',
    vatPercentage: '0',
    discountPercentage: '0',
    buyingPrice: '300',
    sellingPrice: '600',
    tags: 'cloth',
    description: 'Upload test product',
    longDescription: '',
    color: '',
    subCategories: '',
    catsInfo: '[]',
  });

  it.each([
    ['IMG_1.PNG', 'png', 'image/png', '.png'],
    ['photo.jfif', 'jpg', 'image/jpeg', '.jpg'],
    ['Screenshot 2026-12-04.JPG', 'jpg', 'image/jpeg', '.jpg'],
  ])('saves a product with featured image %s', async (filename, key, type, real) => {
    const res = await send('post', '/admin/add-product', editorToken, 'myfile', [
      { buf: IMG[key], name: filename, type },
    ], productForm(`Upload Test ${filename}`));
    expect(res.status).toBe(201);

    const [product] = await ds.query(
      'SELECT filename, "thumbImage" FROM product WHERE name = $1',
      [`Upload Test ${filename}`],
    );
    expect(ext(product.filename)).toBe(real);
    expect(isCleanName(product.filename)).toBe(true);

    // the image and its thumbnail are served, the thumbnail is a real webp
    const image = await request(http).get(`/api/admin/getimage/${product.filename}`);
    expect(image.status).toBe(200);
    expect(image.headers['content-type']).toBe(real === '.png' ? 'image/png' : 'image/jpeg');
    const thumb = await request(http).get(`/api/admin/getimage/${product.thumbImage.replace(/\\/g, '/')}`);
    expect(thumb.status).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/webp');
    expect((await sharp(thumb.body).metadata()).format).toBe('webp');
  });

  it('adds extra pictures (.PNG, .jfif, .webp) with side thumbnails', async () => {
    const res = await send('post', '/admin/add-product-pictures', editorToken, 'myfiles', [
      { buf: IMG.png, name: 'BACK.PNG', type: 'image/png' },
      { buf: IMG.jpg, name: 'side.jfif', type: 'image/jpeg' },
      { buf: IMG.webp, name: 'detail.webp', type: 'image/webp' },
    ]);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: 3, failed: [] });
    const pics = await ds.query('SELECT filename, thumb FROM "product-pictures" ORDER BY id');
    expect(pics.map((p) => ext(p.filename))).toEqual(['.png', '.jpg', '.webp']);
    for (const p of pics) {
      const t = await request(http).get(`/api/admin/getimage/${p.thumb.replace(/\\/g, '/')}`);
      expect(t.status).toBe(200);
    }
  });

  it('refuses a fake featured image with a clear message and saves no product', async () => {
    const snap = await snapshot();
    const res = await send('post', '/admin/add-product', editorToken, 'myfile', [
      { buf: IMG.text, name: 'fake.PNG', type: 'image/png' },
    ], productForm('Should Not Exist'));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('"fake.PNG" is not a supported image. Use a JPG, PNG, WebP or GIF image.');
    expect(await ds.query(`SELECT 1 FROM product WHERE name = 'Should Not Exist'`)).toHaveLength(0);
    expect(await newFiles(snap)).toEqual([]);
  });

  it('refuses a product without a featured image (400, not a 500 crash)', async () => {
    const res = await send('post', '/admin/add-product', editorToken, 'myfile', [], productForm('No Image'));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Please choose an image.');
  });

  it('refuses more than 10 extra pictures at once and keeps none', async () => {
    const snap = await snapshot();
    const files = Array.from({ length: 11 }, (_, i) => ({ buf: IMG.png, name: `p${i}.png`, type: 'image/png' }));
    const res = await send('post', '/admin/add-product-pictures', editorToken, 'myfiles', files);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('You can upload up to 10 images at once.');
    expect(await newFiles(snap)).toEqual([]);
  });

  it('refuses two featured images', async () => {
    const snap = await snapshot();
    const res = await send('post', '/admin/add-product', editorToken, 'myfile', [
      { buf: IMG.png, name: 'a.png', type: 'image/png' },
      { buf: IMG.png, name: 'b.png', type: 'image/png' },
    ], productForm('Two Images'));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Upload one image at a time.');
    expect(await newFiles(snap)).toEqual([]);
  });

  it('still checks permissions BEFORE writing any file', async () => {
    const snap = await snapshot();
    const asCustomer = await send('post', '/admin/add-product', customerToken, 'myfile', [
      { buf: IMG.png, name: 'a.png', type: 'image/png' },
    ], productForm('Customer Product'));
    expect(asCustomer.status).toBe(403);
    const anonymous = await send('post', '/admin/add-product', undefined, 'myfile', [
      { buf: IMG.png, name: 'a.png', type: 'image/png' },
    ], productForm('Anonymous Product'));
    expect(anonymous.status).toBe(401);
    expect(await newFiles(snap)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* other upload routes with their own flows                            */
/* ------------------------------------------------------------------ */

describe('pop-ups and the removed employee upload', () => {
  it('pop-up accepts a .jfif and an uppercase .PNG', async () => {
    for (const [i, file] of [
      { buf: IMG.jpg, name: 'banner.jfif', type: 'image/jpeg' },
      { buf: IMG.png, name: 'BANNER.PNG', type: 'image/png' },
    ].entries()) {
      const res = await send('post', '/admin/pop-ups', editorToken, 'image', [file], {
        title: `Upload test ${i}`,
        startsAt: `2030-0${i + 1}-01T10:00+06:00`,
        endsAt: `2030-0${i + 1}-02T10:00+06:00`,
        enabled: 'false',
      });
      expect(res.status).toBe(201);
      expect(res.body.popUp.filename).toMatch(i === 0 ? /^popup-.*\.jpg$/ : /^popup-.*\.png$/);
    }
  });

  it('pop-up still refuses a non-image with its own message', async () => {
    const snap = await snapshot();
    const res = await send('post', '/admin/pop-ups', editorToken, 'image', [
      { buf: IMG.html, name: 'x.html', type: 'text/html' },
    ], { title: 'Bad', startsAt: '2030-05-01T10:00+06:00', endsAt: '2030-05-02T10:00+06:00', enabled: 'false' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/JPG, PNG, WebP or GIF/);
    expect(await newFiles(snap)).toEqual([]);
  });

  it('the old public employee upload is gone and stores nothing', async () => {
    const snap = await snapshot();
    const res = await send('post', '/employee/upload', undefined, 'file', [
      { buf: IMG.jpg, name: 'x.jpg', type: 'image/jpeg' },
    ]);
    expect(res.status).toBe(404);
    expect(await newFiles(snap)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* product list (admin "All products" / "Publish product" pages)       */
/* ------------------------------------------------------------------ */

describe('GET /admin/view-all-products filter', () => {
  const list = (query: string) => request(http).get(`/api/admin/view-all-products${query}`);

  it('returns published, unpublished and all products like the admin pages expect', async () => {
    // the products added above start unpublished; publish one
    const [first] = await ds.query('SELECT id FROM product ORDER BY id LIMIT 1');
    await ds.query('UPDATE product SET publishable = true WHERE id = $1', [first.id]);
    const [{ total, published }] = await ds.query(
      'SELECT count(*)::int AS total, count(*) FILTER (WHERE publishable)::int AS published FROM product',
    );
    expect(total).toBeGreaterThan(1);

    const all = await list('');
    expect(all.status).toBe(200); // used to be a 500
    expect(all.body).toHaveLength(total);

    const pub = await list('?filter[publishable]=true');
    expect(pub.status).toBe(200);
    expect(pub.body).toHaveLength(published);
    expect(pub.body.every((p) => p.publishable === true)).toBe(true);

    const unpub = await list('?filter[publishable]=false');
    expect(unpub.status).toBe(200);
    expect(unpub.body).toHaveLength(total - published);
    expect(unpub.body.every((p) => p.publishable === false)).toBe(true);
  });

  it.each([
    ['always-true SQL', '?filter=1%3D1'],
    ['always-false SQL', '?filter=1%3D0'],
    ['a subquery on users', '?filter=(SELECT%20count(*)%20FROM%20users)%3E0'],
    ['SQL in the value', "?filter[publishable]=true'%20OR%20'1'%3D'1"],
    ['SQL in the key', '?filter[1%3D1%20OR%20publishable]=true'],
    ['an unknown column', '?filter[buyingPrice]=100'],
  ])('refuses %s with 400 (the filter used to run as raw SQL)', async (_label, query) => {
    const res = await list(query);
    expect(res.status).toBe(400);
    expect(Array.isArray(res.body)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* serving                                                             */
/* ------------------------------------------------------------------ */

describe('serving uploads', () => {
  it('every image route sends a sandbox CSP, so an uploaded page can never run scripts', async () => {
    const legacy = `upload-e2e-legacy-${Date.now()}.html`;
    await fs.writeFile(join(UPLOADS, legacy), IMG.html);
    for (const path of ['/admin/getimage/', '/customer/getimage/', '/employee/getimage/']) {
      const res = await request(http).get(`/api${path}${legacy}`);
      expect(res.status).toBe(200);
      expect(res.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
  });

  it('old images (names without a clean extension) are still served as before', async () => {
    const legacy = `upload-e2e-legacy.jpg-${Date.now()}`;
    await fs.writeFile(join(UPLOADS, legacy), IMG.jpg);
    const res = await request(http)
      .get(`/api/admin/getimage/${legacy}`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect((res.body as Buffer).equals(IMG.jpg)).toBe(true);
  });
});
