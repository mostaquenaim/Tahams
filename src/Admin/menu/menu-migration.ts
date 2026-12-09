import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { updateReturning } from 'src/Variants/sql';
import { freeSlug, legacySeriesSlug, nextAliases, slugify } from './menu-rules';

// One-time move of the menu that used to be worked out in the storefront's
// code (utils/storeLabels.js, utils/catalog.js, the Elite/Regular switch,
// the "Printed" name rule, the "Customize" exception) into data that admins
// manage (docs/MENU.md). After it runs, the menu looks the same as before,
// except that the three categories with "Printed" types now show their
// other types under a "Regular" heading.
//
// Runs at every boot; does nothing once done (row in nav_menu_migration).
// Never throws: a failure is logged and the transaction changes nothing.

const MIGRATION = 'menu-v1';
const LOCK = 'nav-menu-migration';

// Kids' series and their menu names (the storefront's old Little Star rule).
const LITTLE_STAR_LINES = [
  { names: ['tahams-little-star', 'kids'], label: 'Kids' },
  { names: ['toddler'], label: 'Toddler' },
];

interface SeriesRow {
  id: number;
  name: string;
  serial: number;
  slug: string | null;
  aliases: string[] | null;
  isGenderVaried: boolean;
  isForMen: boolean;
  isForWomen: boolean;
  navGroupId: number | null;
  hideInMenu: boolean;
}

@Injectable()
export class MenuMigration implements OnApplicationBootstrap {
  private readonly logger = new Logger('MenuMigration');

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async onApplicationBootstrap() {
    try {
      await this.run();
    } catch (err: any) {
      this.logger.error(`Menu migration FAILED (nothing was changed): ${err?.message}`, err?.stack);
    }
  }

  async run() {
    await this.ds.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [LOCK]);
      const [done] = await m.query('SELECT 1 FROM nav_menu_migration WHERE name = $1', [MIGRATION]);
      if (!done) {
        const report = await this.migrate(m);
        await m.query('INSERT INTO nav_menu_migration (name) VALUES ($1)', [MIGRATION]);
        if (report.length) this.logger.warn(`Menu moved into data: ${report.join('; ')}.`);
      }
      // Every boot: a series added by an older copy of the app has no slug.
      await this.fillMissingSlugs(m);
    });
  }

  private async loadSeries(m: EntityManager): Promise<SeriesRow[]> {
    return m.query(
      `SELECT id, name, serial, slug, aliases, "isGenderVaried", "isForMen", "isForWomen", "navGroupId", "hideInMenu"
         FROM category ORDER BY serial, id`,
    );
  }

  private async takenSlugs(m: EntityManager): Promise<Set<string>> {
    const rows = await m.query(
      `SELECT slug FROM category WHERE slug IS NOT NULL UNION ALL SELECT slug FROM nav_group`,
    );
    return new Set(rows.map((r) => r.slug));
  }

  private async migrate(m: EntityManager): Promise<string[]> {
    const report: string[] = [];
    let series = await this.loadSeries(m);
    const taken = await this.takenSlugs(m);

    // 1. Every series gets the slug its page already had.
    for (const s of series.filter((x) => !x.slug)) {
      const slug = freeSlug(legacySeriesSlug(s), taken);
      taken.add(slug);
      await m.query('UPDATE category SET slug = $2 WHERE id = $1', [s.id, slug]);
    }
    series = await this.loadSeries(m);

    const lineOf = (s: SeriesRow) =>
      s.isGenderVaried ? LITTLE_STAR_LINES.findIndex((l) => l.names.includes(slugify(s.name))) : -1;
    const ungrouped = series.filter((s) => s.navGroupId == null);
    const kids = ungrouped.filter((s) => lineOf(s) >= 0);
    const grownUp = ungrouped.filter((s) => s.isGenderVaried && lineOf(s) < 0);
    const men = grownUp.filter((s) => s.isForMen);
    const women = grownUp.filter((s) => s.isForWomen && !s.isForMen);

    // A gender series for neither men nor women was in no menu at all.
    for (const s of grownUp.filter((x) => !x.isForMen && !x.isForWomen)) {
      await m.query('UPDATE category SET "hideInMenu" = true WHERE id = $1', [s.id]);
      report.push(`series #${s.id} "${s.name}" (no gender) hidden from the menu as before`);
    }
    for (const s of men.filter((x) => x.isForWomen)) {
      report.push(`series #${s.id} "${s.name}" was under both Men and Women; now only under Men`);
    }

    // 2. Groups, in the menu's old order: Men, Lumina by Tahams, Tahams Little Star.
    const groups: { id: number; name: string }[] = [];
    const addGroup = async (name: string, slugBase: string, aliases: string[], members: SeriesRow[]) => {
      if (members.length === 0) return;
      const slug = freeSlug(slugBase, taken);
      taken.add(slug);
      const [row] = await m.query(
        `INSERT INTO nav_group (name, slug, aliases, serial, "hideInMenu") VALUES ($1, $2, $3, 0, false) RETURNING id`,
        [name, slug, aliases.filter((a) => a !== slug)],
      );
      groups.push({ id: row.id, name });
      await m.query('UPDATE category SET "navGroupId" = $2 WHERE id = ANY($1)', [members.map((s) => s.id), row.id]);
      report.push(`group "${name}" with ${members.length} series`);
    };
    await addGroup('Men', 'men', [], men);
    await addGroup('Lumina by Tahams', 'lumina-by-tahams', ['women'], women);

    // Kids' series: menu names become their real names ("Kids - Boys"),
    // kids before toddler, boys before girls.
    const kidsInOrder = [...kids].sort(
      (a, b) => lineOf(a) - lineOf(b) || (a.isForMen ? 0 : 1) - (b.isForMen ? 0 : 1) || a.serial - b.serial,
    );
    let position = 0;
    for (const s of kidsInOrder) {
      const line = LITTLE_STAR_LINES[lineOf(s)].label;
      const who = s.isForMen && !s.isForWomen ? 'Boys' : s.isForWomen && !s.isForMen ? 'Girls' : null;
      const newName = who ? `${line} - ${who}` : line;
      taken.delete(s.slug!);
      const newSlug = freeSlug(slugify(newName), taken);
      taken.add(newSlug);
      // Old links: /categories/men-toddler, and /categories/toddler (both).
      const aliases = nextAliases([slugify(s.name), ...(s.aliases || [])], s.slug, newSlug);
      await m.query('UPDATE category SET name = $2, slug = $3, aliases = $4, serial = $5 WHERE id = $1', [
        s.id,
        newName,
        newSlug,
        aliases,
        ++position,
      ]);
      report.push(`series #${s.id} "${s.name}" renamed "${newName}"`);
    }
    await addGroup('Tahams Little Star', 'tahams-little-star', [], kids);

    // 3. Top row: the groups first (as before), then the other series in
    // their old order.
    let serial = 0;
    for (const g of groups) await m.query('UPDATE nav_group SET serial = $2 WHERE id = $1', [g.id, ++serial]);
    const grouped = new Set([...men, ...women, ...kids].map((s) => s.id));
    for (const s of series.filter((x) => x.navGroupId == null && !grouped.has(x.id))) {
      await m.query('UPDATE category SET serial = $2 WHERE id = $1', [s.id, ++serial]);
    }

    // 4. "Customize" was left out of the menu by name.
    const hidden = await updateReturning(
      m,
      `UPDATE category SET "hideInMenu" = true WHERE lower(btrim(name)) = 'customize' RETURNING id`,
    );
    if (hidden.length) report.push(`"Customize" hidden from the menu`);

    // 5. Labels. Elite / Regular where the switch was on (Regular the
    // default, as before every type not marked Elite was Regular).
    const labelled = new Set<number>(
      (await m.query('SELECT DISTINCT "subCategoryId" AS id FROM nav_label')).map((r) => r.id),
    );
    const addLabels = async (subId: number, names: string[], defaultName: string) => {
      const ids: Record<string, number> = {};
      for (const [i, name] of names.entries()) {
        const [row] = await m.query(
          `INSERT INTO nav_label (name, "sortOrder", "isDefault", "subCategoryId") VALUES ($1, $2, $3, $4) RETURNING id`,
          [name, i, name === defaultName, subId],
        );
        ids[name] = row.id;
      }
      labelled.add(subId);
      return ids;
    };
    const split = await m.query('SELECT id, name FROM "sub-category" WHERE "isEnablePremium" ORDER BY id');
    for (const sub of split) {
      if (labelled.has(sub.id)) continue;
      const ids = await addLabels(sub.id, ['Elite', 'Regular'], 'Regular');
      await m.query(
        `UPDATE "sub-sub-category" SET "navLabelId" = CASE WHEN "isPremium" THEN $2::int ELSE $3::int END WHERE "categoryId" = $1`,
        [sub.id, ids.Elite, ids.Regular],
      );
      report.push(`category #${sub.id} "${sub.name}": Elite / Regular labels`);
    }
    // Types with "printed" in the name were listed last, under "Printed".
    const printed = await m.query(
      `SELECT DISTINCT s.id, s.name FROM "sub-category" s JOIN "sub-sub-category" t ON t."categoryId" = s.id
        WHERE t.name ILIKE '%printed%' ORDER BY s.id`,
    );
    for (const sub of printed) {
      if (labelled.has(sub.id)) continue;
      const ids = await addLabels(sub.id, ['Regular', 'Printed'], 'Regular');
      await m.query(
        `UPDATE "sub-sub-category" SET "navLabelId" = CASE WHEN name ILIKE '%printed%' THEN $2::int ELSE $3::int END WHERE "categoryId" = $1`,
        [sub.id, ids.Printed, ids.Regular],
      );
      report.push(`category #${sub.id} "${sub.name}": Regular / Printed labels`);
    }
    return report;
  }

  /** A series without a slug gets one from its name (made unique). */
  async fillMissingSlugs(m: EntityManager) {
    const missing: { id: number; name: string; groupSlug: string | null }[] = await m.query(
      `SELECT c.id, c.name, g.slug AS "groupSlug" FROM category c LEFT JOIN nav_group g ON g.id = c."navGroupId"
        WHERE c.slug IS NULL ORDER BY c.id`,
    );
    if (missing.length === 0) return;
    const taken = await this.takenSlugs(m);
    for (const s of missing) {
      const slug = freeSlug(slugify(s.name), taken, s.groupSlug);
      taken.add(slug);
      await m.query('UPDATE category SET slug = $2 WHERE id = $1 AND slug IS NULL', [s.id, slug]);
    }
  }
}

export const MENU_MIGRATION_NAME = MIGRATION;
