/* eslint-disable prettier/prettier */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import { dirname, extname, join } from 'path';
import { DataSource, EntityManager } from 'typeorm';
import { HeroSlideEntity } from 'src/Global/Entities/hero-slide.entity';
import { detectImageExt } from 'src/Global/uploads/image-upload';
import { isSafeUploadName, parseBoolean, parseVersion } from '../pop-ups/pop-up-rules';
import {
  HeroSlideInput,
  MAX_LIVE_SLIDES,
  SlideProblems,
  checkOrder,
  checkSlideInput,
  firstSlideProblem,
} from './hero-slide-rules';

export const UPLOADS_DIR = './uploads';

type Upload = Express.Multer.File | undefined;
export type SlideUploads = { desktopImage?: Upload; mobileImage?: Upload };

// Every slide write takes this lock first, so "at most 8 on" and the order
// stay right when two admins save at the same moment.
const WRITE_LOCK = 'hero-slides-write';
const MIGRATION = 'hero-slides-v1';
const MIGRATION_LOCK = 'hero-slides-migration';

// The cover the storefront showed before slides were managed in the panel
// (an image the storefront itself ships in public/).
export const FIRST_SLIDE = {
  desktopImage: '/cover-photos/Tahams-Winter-Cover.jpg',
  alt: 'Tahams winter collection',
  eyebrow: 'Premium Collection',
  heading: 'Design Your Thought',
  subheading: 'Customize premium tees with your unique style — bold, distinctive, and crafted exclusively for you.',
  buttons: [
    { text: 'Customize Now', url: '/customize-tee' },
    { text: 'View Collection', url: '/#new-arrival' },
  ],
};

const badRequest = (problems: SlideProblems) =>
  new BadRequestException({ statusCode: 400, message: firstSlideProblem(problems), fields: problems });

@Injectable()
export class HeroSlidesService implements OnApplicationBootstrap {
  private readonly logger = new Logger('HeroSlides');

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /* ---------------------------------------------------------------- */
  /* Reads                                                             */
  /* ---------------------------------------------------------------- */

  // What the storefront shows: the slides that are on, in order.
  async live() {
    const rows = await this.dataSource.getRepository(HeroSlideEntity).find({
      where: { enabled: true },
      order: { position: 'ASC', id: 'ASC' },
      take: MAX_LIVE_SLIDES,
    });
    return { slides: rows.map((s) => this.publicView(s)) };
  }

  async listForAdmin() {
    const rows = await this.dataSource.getRepository(HeroSlideEntity).find({
      order: { position: 'ASC', id: 'ASC' },
    });
    return { slides: rows.map((s) => this.adminView(s)), maxLive: MAX_LIVE_SLIDES };
  }

  /* ---------------------------------------------------------------- */
  /* Writes. Each returns { data, audit } (audit -> AuditInterceptor). */
  /* ---------------------------------------------------------------- */

  async create(body: unknown, files: SlideUploads) {
    const desktop = files.desktopImage;
    const mobile = files.mobileImage;
    try {
      if (!desktop) throw badRequest({ desktopImage: 'Choose a photo for computers.' });
      await this.verifyImage(desktop, 'desktopImage');
      if (mobile) await this.verifyImage(mobile, 'mobileImage');
      const { value, problems } = checkSlideInput(body);
      if (!value) throw badRequest(problems);

      const saved = await this.dataSource.transaction(async (m) => {
        await this.lock(m);
        if (value.enabled) await this.assertRoomForOneMore(m, null);
        const [{ next }] = await m.query('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM hero_slide');
        const row = m.create(HeroSlideEntity, {
          ...value,
          desktopImage: desktop.filename,
          mobileImage: mobile?.filename ?? null,
          position: Number(next),
        });
        return m.save(row);
      });

      return {
        data: { slide: this.adminView(saved) },
        audit: { action: 'hero_slide.create', entity: 'hero_slide', entityId: saved.id, changes: { from: null, to: this.auditView(saved) } },
      };
    } catch (err) {
      await this.removeFiles(desktop?.filename, mobile?.filename);
      throw err;
    }
  }

  // Full edit. Both photos are optional (absent = keep the current one);
  // removeMobileImage=true drops the phone photo (phones then use the
  // computer photo).
  async update(rawId: string, body: unknown, files: SlideUploads) {
    const desktop = files.desktopImage;
    const mobile = files.mobileImage;
    const replaced: (string | null)[] = [];
    try {
      if (!/^\d{1,9}$/.test(String(rawId))) throw new BadRequestException('Invalid slide id.');
      const id = Number(rawId);
      const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const version = parseVersion(raw.version);
      if (version === null) throw badRequest({ version: 'Missing slide version. Reload the page and try again.' });
      let removeMobile = false;
      if (raw.removeMobileImage !== undefined) {
        const parsed = parseBoolean(raw.removeMobileImage);
        if (parsed === null) throw badRequest({ removeMobileImage: 'Send removeMobileImage: true or false.' });
        removeMobile = parsed;
      }
      if (removeMobile && mobile) {
        throw badRequest({ mobileImage: 'Either choose a new phone photo or remove it, not both.' });
      }
      if (desktop) await this.verifyImage(desktop, 'desktopImage');
      if (mobile) await this.verifyImage(mobile, 'mobileImage');
      const { value, problems } = checkSlideInput(raw, ['version', 'removeMobileImage']);
      if (!value) throw badRequest(problems);

      const result = await this.dataSource.transaction(async (m) => {
        await this.lock(m);
        const current = await this.lockRow(m, id);
        this.assertVersion(current, version);
        if (value.enabled && !current.enabled) await this.assertRoomForOneMore(m, id);

        const before = this.auditView(current);
        if (desktop) {
          replaced.push(current.desktopImage);
          current.desktopImage = desktop.filename;
        }
        if (mobile || removeMobile) {
          replaced.push(current.mobileImage);
          current.mobileImage = mobile ? mobile.filename : null;
        }
        Object.assign(current, value);
        const saved = await m.save(current);
        return { saved, before };
      });

      // Only after the commit: the old photos are no longer used.
      await this.removeFiles(...replaced);
      return {
        data: { slide: this.adminView(result.saved) },
        audit: { action: 'hero_slide.update', entity: 'hero_slide', entityId: id, changes: { from: result.before, to: this.auditView(result.saved) } },
      };
    } catch (err) {
      await this.removeFiles(desktop?.filename, mobile?.filename);
      throw err;
    }
  }

  // Turn on / off without touching anything else.
  async setEnabled(id: number, body: unknown) {
    const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const enabled = parseBoolean(raw.enabled);
    const version = parseVersion(raw.version);
    if (enabled === null) throw badRequest({ enabled: 'Send enabled: true or false.' });
    if (version === null) throw badRequest({ version: 'Missing slide version. Reload the page and try again.' });

    const result = await this.dataSource.transaction(async (m) => {
      await this.lock(m);
      const current = await this.lockRow(m, id);
      this.assertVersion(current, version);
      const before = this.auditView(current);
      if (enabled && !current.enabled) await this.assertRoomForOneMore(m, id);
      current.enabled = enabled;
      const saved = await m.save(current);
      return { saved, before };
    });
    return {
      data: { slide: this.adminView(result.saved) },
      audit: {
        action: enabled ? 'hero_slide.enable' : 'hero_slide.disable',
        entity: 'hero_slide',
        entityId: id,
        changes: { from: result.before, to: this.auditView(result.saved) },
      },
    };
  }

  // New order for ALL slides (ids, first to last). Doesn't bump versions:
  // moving a slide isn't an edit of its content.
  async reorder(body: unknown) {
    const result = await this.dataSource.transaction(async (m) => {
      await this.lock(m);
      const rows: { id: number }[] = await m.query('SELECT id FROM hero_slide ORDER BY position, id');
      const before = rows.map((r) => r.id);
      const { value, problem } = checkOrder(body, before);
      if (!value) {
        const stale = /changed since/.test(problem!);
        throw stale
          ? new ConflictException({ statusCode: 409, code: 'stale_order', message: problem })
          : badRequest({ ids: problem });
      }
      await m.query(
        `UPDATE hero_slide s SET position = o.pos
         FROM unnest($1::int[]) WITH ORDINALITY AS o(id, pos)
         WHERE s.id = o.id`,
        [value],
      );
      return { before, after: value };
    });
    const { slides } = await this.listForAdmin();
    return {
      data: { slides },
      audit: { action: 'hero_slide.reorder', entity: 'hero_slide', entityId: null, changes: { from: result.before, to: result.after } },
    };
  }

  async remove(id: number) {
    const removed = await this.dataSource.transaction(async (m) => {
      await this.lock(m);
      const current = await this.lockRow(m, id);
      await m.delete(HeroSlideEntity, { id });
      return current;
    });
    await this.removeFiles(removed.desktopImage, removed.mobileImage);
    return {
      data: { id },
      audit: { action: 'hero_slide.delete', entity: 'hero_slide', entityId: id, changes: { from: this.auditView(removed), to: null } },
    };
  }

  /* ---------------------------------------------------------------- */
  /* Helpers                                                           */
  /* ---------------------------------------------------------------- */

  private lock(m: EntityManager) {
    return m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [WRITE_LOCK]);
  }

  private async lockRow(m: EntityManager, id: number) {
    const row = await m.findOne(HeroSlideEntity, { where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!row) throw new NotFoundException('This slide no longer exists. Reload the page.');
    return row;
  }

  private assertVersion(row: HeroSlideEntity, version: number) {
    if (row.version !== version) {
      throw new ConflictException({
        statusCode: 409,
        code: 'stale_version',
        message:
          'Someone changed this slide after you opened it (maybe in another tab). Reload to see the latest version, then make your change again.',
      });
    }
  }

  // Turning one more slide on must keep the slider at MAX_LIVE_SLIDES or fewer.
  private async assertRoomForOneMore(m: EntityManager, exceptId: number | null) {
    const [{ count }] = await m.query(
      'SELECT count(*)::int AS count FROM hero_slide WHERE enabled = true AND ($1::int IS NULL OR id <> $1)',
      [exceptId],
    );
    if (count >= MAX_LIVE_SLIDES) {
      throw new ConflictException({
        statusCode: 409,
        message: `The slider already shows ${MAX_LIVE_SLIDES} slides, the most it can. Turn one off first, or save this slide as off.`,
        fields: { enabled: `At most ${MAX_LIVE_SLIDES} slides can be on.` },
      });
    }
  }

  // The real type from the first bytes; a file named .jpg that is really a
  // PNG is renamed so it is served with the right Content-Type.
  private async verifyImage(file: Express.Multer.File, field: 'desktopImage' | 'mobileImage') {
    const handle = await fs.open(file.path, 'r');
    let head: Buffer;
    try {
      const buf = Buffer.alloc(16);
      const { bytesRead } = await handle.read(buf, 0, 16, 0);
      head = buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    const real = detectImageExt(head);
    if (!real) throw badRequest({ [field]: 'That file is not a real JPG, PNG, WebP or GIF image.' });
    const current = extname(file.filename);
    if (current !== real) {
      const filename = file.filename.slice(0, file.filename.length - current.length) + real;
      const path = join(dirname(file.path), filename);
      await fs.rename(file.path, path);
      file.filename = filename;
      file.path = path;
    }
  }

  // Deletes uploads by name. Paths of storefront images ("/cover-photos/...")
  // and anything that isn't a plain file name are never touched.
  private async removeFiles(...names: (string | null | undefined)[]) {
    for (const name of names) {
      if (!isSafeUploadName(name)) continue;
      try {
        await fs.unlink(join(UPLOADS_DIR, name));
      } catch (err) {
        if (err?.code !== 'ENOENT') this.logger.warn(`Could not delete upload ${name}: ${err?.message}`);
      }
    }
  }

  private publicView(s: HeroSlideEntity) {
    return {
      id: s.id,
      desktopImage: s.desktopImage,
      mobileImage: s.mobileImage,
      alt: s.alt,
      eyebrow: s.eyebrow,
      heading: s.heading,
      subheading: s.subheading,
      buttons: s.buttons || [],
      slideUrl: s.slideUrl,
      textPosition: s.textPosition,
      textColour: s.textColour,
      version: s.version,
    };
  }

  private adminView(s: HeroSlideEntity) {
    return { ...this.publicView(s), enabled: s.enabled, position: s.position };
  }

  private auditView(s: HeroSlideEntity) {
    const { id, version, ...rest } = this.adminView(s);
    return rest;
  }

  /* ---------------------------------------------------------------- */
  /* One-time first slide                                              */
  /* ---------------------------------------------------------------- */

  // Runs at every boot; does something only the first time: if there are no
  // slides yet, today's cover becomes slide 1 so the home page looks the
  // same after the deploy. Deleting every slide later doesn't bring it back
  // (the storefront then shows its built-in cover). Never throws.
  async onApplicationBootstrap() {
    try {
      const made = await this.createFirstSlide();
      if (made) this.logger.warn(`Home slider: today's cover is now slide #${made}.`);
    } catch (err) {
      this.logger.error(`Home slider first-slide setup FAILED (nothing was changed): ${err?.message}`, err?.stack);
    }
  }

  async createFirstSlide(): Promise<number | null> {
    return this.dataSource.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [MIGRATION_LOCK]);
      const [done] = await m.query('SELECT 1 FROM nav_menu_migration WHERE name = $1', [MIGRATION]);
      if (done) return null;
      await m.query('INSERT INTO nav_menu_migration (name) VALUES ($1)', [MIGRATION]);
      const [{ count }] = await m.query('SELECT count(*)::int AS count FROM hero_slide');
      if (count > 0) return null;
      const input: HeroSlideInput = {
        ...FIRST_SLIDE,
        slideUrl: null,
        textPosition: 'left',
        textColour: 'light',
        enabled: true,
      };
      const saved = await m.save(
        m.create(HeroSlideEntity, { ...input, mobileImage: null, position: 1 }),
      );
      return saved.id;
    });
  }
}
