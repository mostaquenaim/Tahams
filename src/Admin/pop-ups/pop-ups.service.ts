/* eslint-disable prettier/prettier */
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import { join } from 'path';
import { DataSource, EntityManager } from 'typeorm';
import { PopUpEntity } from 'src/Global/Entities/pop-up.entity';
import {
  FieldProblems,
  PopUpInput,
  checkPopUpInput,
  firstProblem,
  formatBd,
  isSafeUploadName,
  looksLikeImage,
  parseBoolean,
  parseVersion,
  statusOf,
} from './pop-up-rules';

export const UPLOADS_DIR = './uploads';

// Postgres error codes the constraints on pop_up raise.
const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const EXCLUSION_VIOLATION = '23P01';

// One-time legacy migration lock id (any constant unique to this job).
const LEGACY_MIGRATION_LOCK = 724_201_126;
// The old admin form shifted every time by +6 hours from this date on
// (backend commit 1c6d164, "pop up time fix", 2025-06-26).
const LEGACY_SHIFT_SINCE = '2025-06-26';

type UploadedImage = { filename: string; path: string } | undefined;

const badRequest = (problems: FieldProblems) =>
  new BadRequestException({ statusCode: 400, message: firstProblem(problems), fields: problems });

@Injectable()
export class PopUpsService implements OnApplicationBootstrap {
  private readonly logger = new Logger('PopUps');

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /* ---------------------------------------------------------------- */
  /* Reads                                                             */
  /* ---------------------------------------------------------------- */

  // What the storefront shows right now, decided by the database clock so a
  // visitor's wrong device clock or a cached page can't change it.
  async live() {
    const now = await this.dbNow(this.dataSource.manager);
    const p = await this.dataSource.getRepository(PopUpEntity)
      .createQueryBuilder('p')
      .where('p.enabled = true')
      .andWhere('p.startsAt <= :now AND p.endsAt > :now', { now })
      .orderBy('p.startsAt', 'ASC')
      .getOne();
    return {
      serverNow: now.toISOString(),
      popUp: p
        ? {
            id: p.id,
            title: p.title,
            filename: p.filename,
            url: p.url,
            startsAt: p.startsAt!.toISOString(),
            endsAt: p.endsAt!.toISOString(),
            version: p.version,
          }
        : null,
    };
  }

  // Every pop-up for the admin page, with its status at the database clock.
  async listForAdmin() {
    const now = await this.dbNow(this.dataSource.manager);
    const rows = await this.dataSource.getRepository(PopUpEntity).find({ order: { id: 'DESC' } });
    const rank = { live: 0, scheduled: 1, off: 2, ended: 3 };
    const popUps = rows
      .map((p) => this.toAdminView(p, now))
      .sort((a, b) => {
        if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
        // scheduled: soonest first; everything else: most recent end first
        if (a.status === 'scheduled') return Date.parse(a.startsAt!) - Date.parse(b.startsAt!);
        return (Date.parse(b.endsAt || '') || 0) - (Date.parse(a.endsAt || '') || 0) || b.id - a.id;
      });
    return { serverNow: now.toISOString(), popUps };
  }

  /* ---------------------------------------------------------------- */
  /* Writes. Each returns { data, audit } (audit -> AuditInterceptor). */
  /* ---------------------------------------------------------------- */

  async create(body: unknown, image: UploadedImage) {
    try {
      if (!image) throw badRequest({ image: 'Choose an image for the pop-up.' });
      await this.assertRealImage(image);

      const saved = await this.dataSource.transaction(async (m) => {
        const now = await this.dbNow(m);
        const { value, problems } = checkPopUpInput(body, 'create', now);
        if (!value) throw badRequest(problems);
        await this.assertTitleFree(m, value.title, null);
        if (value.enabled) await this.assertNoOverlap(m, value, null);

        const row = m.create(PopUpEntity, {
          filename: image.filename,
          title: value.title,
          url: value.url,
          enabled: value.enabled,
          startsAt: value.startsAt,
          endsAt: value.endsAt,
        });
        const out = await m.save(row);
        return { row: out, now };
      });

      return {
        data: { popUp: this.toAdminView(saved.row, saved.now), serverNow: saved.now.toISOString() },
        audit: { action: 'pop_up.create', entity: 'pop_up', entityId: saved.row.id, changes: { from: null, to: this.auditView(saved.row) } },
      };
    } catch (err) {
      await this.removeFile(image?.filename);
      throw this.translateDbError(err);
    }
  }

  // Full edit. The image is optional (keeps the current one when absent).
  async update(rawId: string, body: unknown, image: UploadedImage) {
    let oldFile: string | null = null;
    try {
      if (!/^\d{1,9}$/.test(String(rawId))) throw new BadRequestException('Invalid pop-up id.');
      const id = Number(rawId);
      const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const version = parseVersion(raw.version);
      if (version === null) throw badRequest({ version: 'Missing pop-up version. Reload the page and try again.' });
      if (image) await this.assertRealImage(image);

      const result = await this.dataSource.transaction(async (m) => {
        const now = await this.dbNow(m);
        const current = await this.lockRow(m, id);
        this.assertVersion(current, version);

        const { value, problems } = checkPopUpInput(raw, 'update', now, ['version']);
        if (!value) throw badRequest(problems);
        await this.assertTitleFree(m, value.title, id);
        if (value.enabled) await this.assertNoOverlap(m, value, id);

        const before = this.auditView(current);
        if (image) {
          oldFile = current.filename;
          current.filename = image.filename;
        }
        Object.assign(current, {
          title: value.title,
          url: value.url,
          enabled: value.enabled,
          startsAt: value.startsAt,
          endsAt: value.endsAt,
        });
        const saved = await m.save(current);
        return { saved, before, now };
      });

      // Only after the commit: the old image is no longer referenced.
      if (oldFile) await this.removeFile(oldFile);
      return {
        data: { popUp: this.toAdminView(result.saved, result.now), serverNow: result.now.toISOString() },
        audit: { action: 'pop_up.update', entity: 'pop_up', entityId: id, changes: { from: result.before, to: this.auditView(result.saved) } },
      };
    } catch (err) {
      await this.removeFile(image?.filename);
      throw this.translateDbError(err);
    }
  }

  // Turn on / off without touching anything else.
  async setEnabled(id: number, body: unknown) {
    const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const enabled = parseBoolean(raw.enabled);
    const version = parseVersion(raw.version);
    if (enabled === null) throw badRequest({ enabled: 'Send enabled: true or false.' });
    if (version === null) throw badRequest({ version: 'Missing pop-up version. Reload the page and try again.' });

    try {
      const result = await this.dataSource.transaction(async (m) => {
        const now = await this.dbNow(m);
        const current = await this.lockRow(m, id);
        this.assertVersion(current, version);
        const before = this.auditView(current);

        if (enabled && !current.enabled) {
          if (!current.startsAt || !current.endsAt || current.endsAt <= current.startsAt) {
            throw badRequest({ startsAt: 'This pop-up has no valid start and end time. Edit it first.' });
          }
          if (current.endsAt.getTime() <= now.getTime()) {
            throw badRequest({ endsAt: `This pop-up ended on ${formatBd(current.endsAt)}. Edit it and choose a later end time first.` });
          }
          await this.assertNoOverlap(m, { startsAt: current.startsAt, endsAt: current.endsAt }, id);
        }
        current.enabled = enabled;
        const saved = await m.save(current);
        return { saved, before, now };
      });

      return {
        data: { popUp: this.toAdminView(result.saved, result.now), serverNow: result.now.toISOString() },
        audit: {
          action: enabled ? 'pop_up.enable' : 'pop_up.disable',
          entity: 'pop_up',
          entityId: id,
          changes: { from: result.before, to: this.auditView(result.saved) },
        },
      };
    } catch (err) {
      throw this.translateDbError(err);
    }
  }

  async remove(id: number) {
    const removed = await this.dataSource.transaction(async (m) => {
      const current = await this.lockRow(m, id);
      await m.delete(PopUpEntity, { id });
      return current;
    });
    await this.removeFile(removed.filename);
    return {
      data: { id },
      audit: { action: 'pop_up.delete', entity: 'pop_up', entityId: id, changes: { from: this.auditView(removed), to: null } },
    };
  }

  /* ---------------------------------------------------------------- */
  /* Helpers                                                           */
  /* ---------------------------------------------------------------- */

  private async dbNow(m: EntityManager): Promise<Date> {
    const [{ now }] = await m.query('SELECT now() AS now');
    return new Date(now);
  }

  private async lockRow(m: EntityManager, id: number) {
    const row = await m.findOne(PopUpEntity, { where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!row) throw new NotFoundException('This pop-up no longer exists. Reload the page.');
    return row;
  }

  private assertVersion(row: PopUpEntity, version: number) {
    if (row.version !== version) {
      throw new ConflictException({
        statusCode: 409,
        code: 'stale_version',
        message:
          'Someone changed this pop-up after you opened it (maybe in another tab). Reload to see the latest version, then make your change again.',
      });
    }
  }

  private async assertTitleFree(m: EntityManager, title: string, exceptId: number | null) {
    const qb = m.getRepository(PopUpEntity).createQueryBuilder('p')
      .where('LOWER(p.title) = LOWER(:title)', { title });
    if (exceptId !== null) qb.andWhere('p.id <> :id', { id: exceptId });
    if (await qb.getExists()) {
      throw new ConflictException({ statusCode: 409, message: `A pop-up named "${title}" already exists. Choose another title.`, fields: { title: 'This title is already used.' } });
    }
  }

  // Friendly version of the database's no-overlap constraint, naming the
  // pop-up in the way. The constraint stays the real guarantee (races).
  private async assertNoOverlap(
    m: EntityManager,
    value: Pick<PopUpInput, 'startsAt' | 'endsAt'>,
    exceptId: number | null,
  ) {
    const qb = m.getRepository(PopUpEntity).createQueryBuilder('p')
      .where('p.enabled = true')
      .andWhere('p.startsAt < :end AND p.endsAt > :start', { start: value.startsAt, end: value.endsAt })
      .orderBy('p.startsAt', 'ASC');
    if (exceptId !== null) qb.andWhere('p.id <> :id', { id: exceptId });
    const other = await qb.getOne();
    if (other) {
      throw new ConflictException({
        statusCode: 409,
        message: `These times overlap with "${other.title}" (${formatBd(other.startsAt!)} – ${formatBd(other.endsAt!)}, Bangladesh time). Only one pop-up can be on at a time: change the times, or turn "${other.title}" off first.`,
        fields: { startsAt: 'Overlaps another pop-up that is on.', endsAt: 'Overlaps another pop-up that is on.' },
        conflictId: other.id,
      });
    }
  }

  private async assertRealImage(image: NonNullable<UploadedImage>) {
    const handle = await fs.open(image.path, 'r');
    try {
      const head = Buffer.alloc(12);
      const { bytesRead } = await handle.read(head, 0, 12, 0);
      if (!looksLikeImage(head.subarray(0, bytesRead))) {
        throw badRequest({ image: 'That file is not a real JPG, PNG, WebP or GIF image.' });
      }
    } finally {
      await handle.close();
    }
  }

  private async removeFile(name: string | null | undefined) {
    if (!isSafeUploadName(name)) return;
    try {
      await fs.unlink(join(UPLOADS_DIR, name));
    } catch (err) {
      if (err?.code !== 'ENOENT') this.logger.warn(`Could not delete upload ${name}: ${err?.message}`);
    }
  }

  // Constraint errors that slipped past the friendly checks (two saves at
  // the same moment) become clear 409s instead of 500s.
  private translateDbError(err: any) {
    if (err instanceof HttpException) return err;
    const code = err?.driverError?.code ?? err?.code;
    if (code === EXCLUSION_VIOLATION) {
      return new ConflictException('These times overlap with another pop-up that is on. Reload the page to see it.');
    }
    if (code === UNIQUE_VIOLATION) {
      return new ConflictException({ statusCode: 409, message: 'A pop-up with this title already exists. Choose another title.', fields: { title: 'This title is already used.' } });
    }
    if (code === CHECK_VIOLATION) {
      return new BadRequestException('A pop-up that is on needs an end time after its start time.');
    }
    return err;
  }

  private toAdminView(p: PopUpEntity, now: Date) {
    return {
      id: p.id,
      title: p.title,
      filename: p.filename,
      url: p.url,
      enabled: p.enabled,
      startsAt: p.startsAt ? p.startsAt.toISOString() : null,
      endsAt: p.endsAt ? p.endsAt.toISOString() : null,
      version: p.version,
      status: statusOf(p, now),
    };
  }

  private auditView(p: PopUpEntity) {
    return {
      title: p.title,
      filename: p.filename,
      url: p.url,
      enabled: p.enabled,
      startsAt: p.startsAt ? p.startsAt.toISOString() : null,
      endsAt: p.endsAt ? p.endsAt.toISOString() : null,
    };
  }

  /* ---------------------------------------------------------------- */
  /* One-time legacy migration                                         */
  /* ---------------------------------------------------------------- */

  // Runs at every boot; does nothing once the data is migrated. Never throws:
  // a failure here must not take the whole shop down (it is logged loudly,
  // and the transaction leaves the data untouched).
  async onApplicationBootstrap() {
    try {
      await this.migrateLegacyData();
    } catch (err) {
      this.logger.error(`Legacy pop-up migration FAILED (nothing was changed): ${err?.message}`, err?.stack);
    }
  }

  async migrateLegacyData() {
    await this.dataSource.transaction(async (tx) => {
      // queryRunner.query(..., true) returns { records, affected }.
      const m = tx.queryRunner!;
      // Several instances may boot at once (PM2 cluster): one at a time.
      await m.query('SELECT pg_advisory_xact_lock($1)', [LEGACY_MIGRATION_LOCK]);

      // Old values are naive timestamps holding the admin's Bangladesh wall
      // clock, plus 6 hours for rows saved after the "time fix". Converting
      // with AT TIME ZONE 'Asia/Dhaka' gives the exact intended instant,
      // whatever the server's own time zone is.
      const shift = `CASE WHEN "createdAt" >= '${LEGACY_SHIFT_SINCE}' THEN interval '6 hours' ELSE interval '0' END`;
      const starts = await m.query(
        `UPDATE pop_up SET "startsAt" = ("startDate" - ${shift}) AT TIME ZONE 'Asia/Dhaka'
         WHERE "startsAt" IS NULL AND "startDate" IS NOT NULL`,
        [], true,
      );
      const ends = await m.query(
        `UPDATE pop_up SET "endsAt" = ("endDate" - ${shift}) AT TIME ZONE 'Asia/Dhaka'
         WHERE "endsAt" IS NULL AND "endDate" IS NOT NULL`,
        [], true,
      );

      // The old "which one is active" table: keep exactly that choice by
      // enabling only the pop-up it pointed at (if it was still flagged
      // active and has a usable window), then drop it. Its foreign key would
      // otherwise block deleting that pop-up.
      const [{ present }] = await m.query(`SELECT to_regclass('public.active_pop_up') IS NOT NULL AS present`);
      let enabledId: number | null = null;
      if (present) {
        const chosen = await m.query(
          `UPDATE pop_up p SET enabled = true
           FROM (SELECT "popupId" FROM active_pop_up WHERE "popupId" IS NOT NULL ORDER BY id LIMIT 1) a
           WHERE p.id = a."popupId" AND p."isActive" = true
             AND p."startsAt" IS NOT NULL AND p."endsAt" > p."startsAt"
             AND NOT EXISTS (SELECT 1 FROM pop_up o WHERE o.enabled = true)
           RETURNING p.id`,
          [], true,
        );
        enabledId = chosen.records?.[0]?.id ?? null;
        await m.query('DROP TABLE active_pop_up');
      }

      if (starts.affected || ends.affected || present) {
        this.logger.warn(
          `Migrated legacy pop-ups: ${starts.affected ?? 0} start time(s), ${ends.affected ?? 0} end time(s) converted to Bangladesh-time instants; ` +
          (present ? `kept pop-up #${enabledId ?? 'none'} on and removed the old active_pop_up table.` : 'no active_pop_up table.'),
        );
      }
    });
  }
}
