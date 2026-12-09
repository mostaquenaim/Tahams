import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import {
  LABELS_PER_CATEGORY_MAX,
  LabelRow,
  MenuInputError,
  TypeRow,
  buildSections,
  effectiveLabelId,
  freeSlug,
  labelDeleteBlocker,
  labelOrder,
  nameKey,
  nextAliases,
  orderMismatch,
  parseName,
  parseOrder,
  slugify,
} from './menu-rules';

// The site menu (docs/MENU.md): menu groups, series in the menu, category
// labels, and moving categories and product types. Every write runs in a
// transaction holding one lock, so two admins can't interleave half-done
// changes (two defaults, two groups with one slug, ...).

const LOCK = 'nav-menu';

const isUniqueViolation = (e: any) => e?.code === '23505';

@Injectable()
export class MenuService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  /* ---------------------------------------------------------------- */
  /* Reads                                                             */
  /* ---------------------------------------------------------------- */

  /**
   * The storefront menu in one call: the top row (groups and series
   * without a group, by serial), each with its series, categories and
   * product types under their labels. Hidden groups/series and disabled
   * categories/types are left out.
   */
  async publicMenu() {
    const [groups, series, categories, labels, types] = await Promise.all([
      this.ds.query(`SELECT id, name, slug, serial FROM nav_group WHERE NOT "hideInMenu"`),
      this.ds.query(
        `SELECT id, name, slug, filename, serial, "navGroupId" FROM category WHERE NOT "hideInMenu"`,
      ),
      this.ds.query(`SELECT id, name, "categoryId" AS "seriesId" FROM "sub-category" WHERE NOT "isDisabled" ORDER BY id`),
      this.labels(this.ds.manager),
      this.ds.query(
        `SELECT id, name, "categoryId", "navLabelId" FROM "sub-sub-category" WHERE NOT "isDisabled"`,
      ),
    ]);

    const typesByCategory = groupBy<TypeRow>(types, (t) => t.categoryId);
    const labelsByCategory = groupBy<LabelRow>(labels, (l) => l.subCategoryId);
    const categoriesBySeries = groupBy<any>(categories, (c) => c.seriesId);
    const bySerial = (a: any, b: any) => a.serial - b.serial || a.id - b.id;

    const seriesNode = (s: any) => ({
      id: s.id,
      name: s.name,
      slug: s.slug || slugify(s.name),
      filename: s.filename || null,
      categories: (categoriesBySeries.get(s.id) || []).map((c) => ({
        id: c.id,
        name: c.name,
        sections: buildSections(c.id, labelsByCategory.get(c.id) || [], typesByCategory.get(c.id) || []).map(
          ({ label, types: list }) => ({ label, types: list }),
        ),
      })),
    });

    const seriesByGroup = groupBy<any>(series, (s) => s.navGroupId);
    const top = [
      ...groups.map((g) => ({ kind: 'group', serial: g.serial, id: g.id, g })),
      ...series.filter((s) => s.navGroupId == null).map((s) => ({ kind: 'series', serial: s.serial, id: s.id, s })),
    ].sort((a, b) => a.serial - b.serial || (a.kind === b.kind ? a.id - b.id : a.kind === 'group' ? -1 : 1));

    return {
      entries: top.map((item) =>
        item.kind === 'group'
          ? {
              kind: 'group',
              id: item.g.id,
              name: item.g.name,
              slug: item.g.slug,
              series: (seriesByGroup.get(item.g.id) || []).sort(bySerial).map(seriesNode),
            }
          : { kind: 'series', ...seriesNode(item.s) },
      ),
    };
  }

  /** Everything the admin menu pages need, hidden things included. */
  async manage() {
    const m = this.ds.manager;
    const [groups, series, categories, labels, types] = await Promise.all([
      m.query(
        `SELECT g.id, g.name, g.slug, g.aliases, g.serial, g."hideInMenu",
                (SELECT count(*)::int FROM category c WHERE c."navGroupId" = g.id) AS "seriesCount"
           FROM nav_group g ORDER BY g.serial, g.id`,
      ),
      m.query(
        `SELECT id, name, slug, aliases, serial, filename, "navGroupId", "hideInMenu"
           FROM category ORDER BY serial, id`,
      ),
      m.query(`SELECT id, name, "categoryId" AS "seriesId", "isDisabled" FROM "sub-category" ORDER BY id`),
      this.labels(m),
      m.query(`SELECT id, name, "categoryId", "navLabelId" FROM "sub-sub-category"`),
    ]);
    const labelsByCategory = groupBy<LabelRow>(labels, (l) => l.subCategoryId);
    const counts = new Map<number, number>();
    for (const t of types as TypeRow[]) {
      const id = effectiveLabelId(t, labelsByCategory.get(t.categoryId) || []);
      if (id != null) counts.set(id, (counts.get(id) || 0) + 1);
    }
    return {
      groups,
      series: series.map((s) => ({ ...s, slug: s.slug || slugify(s.name) })),
      categories: categories.map((c) => ({
        ...c,
        typeCount: (types as TypeRow[]).filter((t) => t.categoryId === c.id).length,
        labels: (labelsByCategory.get(c.id) || [])
          .sort(labelOrder)
          .map((l) => ({ ...l, typeCount: counts.get(l.id) || 0 })),
      })),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Groups                                                            */
  /* ---------------------------------------------------------------- */

  async createGroup(body: { name?: unknown }) {
    return this.write(async (m) => {
      const name = checked(() => parseName(body?.name, 'group'));
      await this.assertGroupNameFree(m, name, 0);
      const slug = freeSlug(slugify(name), await this.takenSlugs(m));
      const serial = (await this.maxTopSerial(m)) + 1;
      const [row] = await m.query(
        `INSERT INTO nav_group (name, slug, aliases, serial, "hideInMenu") VALUES ($1, $2, '{}', $3, false)
         RETURNING id, name, slug, aliases, serial, "hideInMenu"`,
        [name, slug, serial],
      );
      return { ...row, seriesCount: 0 };
    });
  }

  async updateGroup(id: number, body: { name?: unknown; hideInMenu?: unknown }) {
    return this.write(async (m) => {
      const group = await this.findGroup(m, id);
      let { name, slug, aliases } = group;
      if (body?.name !== undefined) {
        name = checked(() => parseName(body.name, 'group'));
        if (nameKey(name) !== nameKey(group.name)) await this.assertGroupNameFree(m, name, id);
        if (slugify(name) !== group.slug && slugify(name) !== '') {
          const taken = await this.takenSlugs(m);
          taken.delete(group.slug);
          slug = freeSlug(slugify(name), taken);
          aliases = nextAliases(group.aliases, group.slug, slug);
        }
      }
      const hideInMenu = body?.hideInMenu === undefined ? group.hideInMenu : checkedBool(body.hideInMenu, 'hideInMenu');
      await m.query(
        `UPDATE nav_group SET name = $2, slug = $3, aliases = $4, "hideInMenu" = $5 WHERE id = $1`,
        [id, name, slug, aliases, hideInMenu],
      );
      return { before: group, after: { ...group, name, slug, aliases, hideInMenu } };
    });
  }

  async deleteGroup(id: number) {
    return this.write(async (m) => {
      const group = await this.findGroup(m, id);
      const [{ n }] = await m.query('SELECT count(*)::int AS n FROM category WHERE "navGroupId" = $1', [id]);
      if (n > 0) {
        throw new ConflictException(
          `"${group.name}" still has ${n} series. Move them out of the group on the Series page first.`,
        );
      }
      await m.query('DELETE FROM nav_group WHERE id = $1', [id]);
      return { id, name: group.name };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Series                                                            */
  /* ---------------------------------------------------------------- */

  /** New series (admin "Add series"): at the end of the menu's top row. */
  async createSeries(body: { name?: unknown; filename?: unknown }) {
    return this.write(async (m) => {
      const name = checked(() => parseName(body?.name, 'series'));
      const filename = body?.filename === undefined ? null : checkedImage(body.filename);
      const slug = freeSlug(slugify(name), await this.takenSlugs(m));
      const serial = (await this.maxTopSerial(m)) + 1;
      const [row] = await m.query(
        `INSERT INTO category (name, serial, filename, slug) VALUES ($1, $2, $3, $4) RETURNING *`,
        [name, serial, filename, slug],
      );
      return row;
    });
  }

  /**
   * Rename, new picture, menu group (null: none) and shown/hidden. A new
   * name moves its page to the new slug; the old one keeps working.
   */
  async updateSeries(
    id: number,
    body: { name?: unknown; filename?: unknown; navGroupId?: unknown; hideInMenu?: unknown },
  ) {
    return this.write(async (m) => {
      const s = await this.findSeries(m, id);
      let { name, slug, aliases, serial, filename } = s;
      let navGroupId: number | null = s.navGroupId;
      if (body?.navGroupId !== undefined) {
        navGroupId = body.navGroupId === null ? null : checkedId(body.navGroupId, 'navGroupId');
        if (navGroupId !== null) await this.findGroup(m, navGroupId);
        if (navGroupId !== s.navGroupId) {
          // Last in its new place.
          serial =
            navGroupId === null
              ? (await this.maxTopSerial(m)) + 1
              : (await m.query('SELECT COALESCE(max(serial), 0)::int AS n FROM category WHERE "navGroupId" = $1', [
                  navGroupId,
                ]))[0].n + 1;
        }
      }
      if (body?.name !== undefined) {
        name = checked(() => parseName(body.name, 'series'));
        const base = slugify(name);
        if (base && base !== s.slug) {
          const taken = await this.takenSlugs(m);
          if (s.slug) taken.delete(s.slug);
          const groupSlug = navGroupId
            ? (await m.query('SELECT slug FROM nav_group WHERE id = $1', [navGroupId]))[0]?.slug
            : null;
          slug = freeSlug(base, taken, groupSlug);
          aliases = nextAliases(s.aliases, s.slug, slug);
        }
      }
      if (body?.filename !== undefined) filename = checkedImage(body.filename);
      const hideInMenu = body?.hideInMenu === undefined ? s.hideInMenu : checkedBool(body.hideInMenu, 'hideInMenu');
      await m.query(
        `UPDATE category SET name = $2, slug = $3, aliases = $4, serial = $5, filename = $6, "navGroupId" = $7, "hideInMenu" = $8
          WHERE id = $1`,
        [id, name, slug, aliases, serial, filename, navGroupId, hideInMenu],
      );
      return {
        before: pickSeries(s),
        after: pickSeries({ ...s, name, slug, aliases, serial, filename, navGroupId, hideInMenu }),
      };
    });
  }

  /** The whole menu order at once (admin "Rearrange menu"). */
  async saveOrder(body: unknown) {
    const input = checked(() => parseOrder(body));
    return this.write(async (m) => {
      const groups = await m.query('SELECT id FROM nav_group');
      const series = await m.query('SELECT id, "navGroupId" FROM category');
      const problem = orderMismatch(input, groups, series);
      if (problem) throw new ConflictException(problem);
      for (const [i, item] of input.top.entries()) {
        await m.query(`UPDATE ${item.type === 'group' ? 'nav_group' : 'category'} SET serial = $2 WHERE id = $1`, [
          item.id,
          i + 1,
        ]);
      }
      for (const g of input.groups) {
        for (const [i, seriesId] of g.series.entries()) {
          await m.query('UPDATE category SET serial = $2 WHERE id = $1', [seriesId, i + 1]);
        }
      }
      return { saved: true };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Labels                                                            */
  /* ---------------------------------------------------------------- */

  async createLabel(categoryId: number, body: { name?: unknown }) {
    return this.write(async (m) => {
      const category = await this.findCategory(m, categoryId);
      const name = checked(() => parseName(body?.name, 'label'));
      const own = await this.labelsOf(m, categoryId);
      if (own.length >= LABELS_PER_CATEGORY_MAX) {
        throw new BadRequestException(`A category can have at most ${LABELS_PER_CATEGORY_MAX} labels.`);
      }
      assertLabelNameFree(own, name, 0, category.name);
      const [row] = await m.query(
        `INSERT INTO nav_label (name, "sortOrder", "isDefault", "subCategoryId") VALUES ($1, $2, $3, $4)
         RETURNING id, name, "sortOrder", "isDefault", "subCategoryId"`,
        [name, own.reduce((max, l) => Math.max(max, l.sortOrder), -1) + 1, own.length === 0, categoryId],
      );
      return row;
    });
  }

  async renameLabel(id: number, body: { name?: unknown }) {
    return this.write(async (m) => {
      const label = await this.findLabel(m, id);
      const name = checked(() => parseName(body?.name, 'label'));
      const category = await this.findCategory(m, label.subCategoryId);
      assertLabelNameFree(await this.labelsOf(m, label.subCategoryId), name, id, category.name);
      await m.query('UPDATE nav_label SET name = $2 WHERE id = $1', [id, name]);
      return { before: label, after: { ...label, name } };
    });
  }

  async setDefaultLabel(id: number) {
    return this.write(async (m) => {
      const label = await this.findLabel(m, id);
      // Two steps: the index allows one default per category at any moment.
      await m.query('UPDATE nav_label SET "isDefault" = false WHERE "subCategoryId" = $1 AND "isDefault"', [
        label.subCategoryId,
      ]);
      await m.query('UPDATE nav_label SET "isDefault" = true WHERE id = $1', [id]);
      return { ...label, isDefault: true };
    });
  }

  async reorderLabels(categoryId: number, ids: number[]) {
    return this.write(async (m) => {
      await this.findCategory(m, categoryId);
      const own = await this.labelsOf(m, categoryId);
      const want = own.map((l) => l.id).sort((a, b) => a - b);
      const got = [...ids].sort((a, b) => a - b);
      if (want.length !== got.length || want.some((v, i) => v !== got[i])) {
        throw new ConflictException('The labels changed since this page was opened. Reload the page and try again.');
      }
      for (const [i, labelId] of ids.entries()) {
        await m.query('UPDATE nav_label SET "sortOrder" = $2 WHERE id = $1', [labelId, i]);
      }
      return { saved: true };
    });
  }

  /** Its product types move to the default label (or, for the last label, the plain list). */
  async deleteLabel(id: number) {
    return this.write(async (m) => {
      const label = await this.findLabel(m, id);
      const own = await this.labelsOf(m, label.subCategoryId);
      const blocker = labelDeleteBlocker(label, own);
      if (blocker) throw new ConflictException(blocker);
      const fallback = own.find((l) => l.isDefault && l.id !== id) ?? null;
      const [{ n }] = await m.query(
        'SELECT count(*)::int AS n FROM "sub-sub-category" WHERE "navLabelId" = $1',
        [id],
      );
      await m.query('UPDATE "sub-sub-category" SET "navLabelId" = $2 WHERE "navLabelId" = $1', [
        id,
        fallback?.id ?? null,
      ]);
      await m.query('DELETE FROM nav_label WHERE id = $1', [id]);
      return { id, name: label.name, typesMoved: n, movedTo: fallback?.name ?? null };
    });
  }

  /** labelId null: the category's default label. */
  async setTypeLabel(typeId: number, labelId: unknown) {
    return this.write(async (m) => {
      const type = await this.findType(m, typeId);
      let next: number | null = null;
      if (labelId !== null && labelId !== undefined) {
        next = checkedId(labelId, 'labelId');
        const label = await this.findLabel(m, next);
        if (label.subCategoryId !== type.categoryId) {
          throw new BadRequestException(`That label belongs to another category than "${type.name}".`);
        }
      }
      await m.query('UPDATE "sub-sub-category" SET "navLabelId" = $2 WHERE id = $1', [typeId, next]);
      return { before: { navLabelId: type.navLabelId }, after: { navLabelId: next } };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Moves                                                             */
  /* ---------------------------------------------------------------- */

  /** A category to another series, with its labels and product types. */
  async moveCategory(categoryId: number, seriesId: unknown) {
    return this.write(async (m) => {
      const category = await this.findCategory(m, categoryId);
      const target = await this.findSeries(m, checkedId(seriesId, 'seriesId'));
      if (category.categoryId === target.id) return { moved: false, from: target.id, to: target.id };
      const [clash] = await m.query(
        `SELECT name FROM "sub-category" WHERE "categoryId" = $1 AND lower(btrim(name)) = $2 AND id <> $3 LIMIT 1`,
        [target.id, nameKey(category.name), categoryId],
      );
      if (clash) {
        throw new ConflictException(
          `"${target.name}" already has a category called "${clash.name}". Rename one of them first.`,
        );
      }
      await m.query('UPDATE "sub-category" SET "categoryId" = $2 WHERE id = $1', [categoryId, target.id]);
      return { moved: true, from: category.categoryId, to: target.id };
    });
  }

  /**
   * A product type to another category (its products, stock and orders
   * keep pointing at it). Its label is cleared: it goes under the new
   * category's default.
   */
  async moveType(typeId: number, categoryId: unknown) {
    return this.write(async (m) => {
      const type = await this.findType(m, typeId);
      const target = await this.findCategory(m, checkedId(categoryId, 'categoryId'));
      if (type.categoryId === target.id) return { moved: false, from: target.id, to: target.id };
      const [clash] = await m.query(
        `SELECT name FROM "sub-sub-category" WHERE "categoryId" = $1 AND lower(btrim(name)) = $2 AND id <> $3 LIMIT 1`,
        [target.id, nameKey(type.name), typeId],
      );
      if (clash) {
        throw new ConflictException(
          `"${target.name}" already has a product type called "${clash.name}". Rename one of them first.`,
        );
      }
      await m.query('UPDATE "sub-sub-category" SET "categoryId" = $2, "navLabelId" = NULL WHERE id = $1', [
        typeId,
        target.id,
      ]);
      return { moved: true, from: type.categoryId, to: target.id };
    });
  }

  /** Rename a category (admin Categories page). */
  async renameCategory(id: number, body: { name?: unknown }) {
    return this.write(async (m) => {
      const category = await this.findCategory(m, id);
      const name = checked(() => parseName(body?.name, 'category'));
      await m.query('UPDATE "sub-category" SET name = $2 WHERE id = $1', [id, name]);
      return { before: { name: category.name }, after: { name } };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Helpers                                                           */
  /* ---------------------------------------------------------------- */

  private async write<T>(work: (m: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.ds.transaction(async (m) => {
        await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [LOCK]);
        return work(m);
      });
    } catch (e) {
      // A unique index caught what the checks above should have.
      if (isUniqueViolation(e)) throw new ConflictException('That name or link is already in use. Try another name.');
      throw e;
    }
  }

  private labels(m: EntityManager): Promise<LabelRow[]> {
    return m.query(`SELECT id, name, "sortOrder", "isDefault", "subCategoryId" FROM nav_label`);
  }

  private async labelsOf(m: EntityManager, categoryId: number): Promise<LabelRow[]> {
    const rows: LabelRow[] = await m.query(
      `SELECT id, name, "sortOrder", "isDefault", "subCategoryId" FROM nav_label WHERE "subCategoryId" = $1`,
      [categoryId],
    );
    return rows.sort(labelOrder);
  }

  private async takenSlugs(m: EntityManager): Promise<Set<string>> {
    const rows = await m.query(
      `SELECT slug FROM category WHERE slug IS NOT NULL UNION ALL SELECT slug FROM nav_group`,
    );
    return new Set(rows.map((r) => r.slug));
  }

  /** Highest serial in the top row (groups and series without a group). */
  private async maxTopSerial(m: EntityManager): Promise<number> {
    const [{ n }] = await m.query(
      `SELECT GREATEST(
          (SELECT COALESCE(max(serial), 0) FROM nav_group),
          (SELECT COALESCE(max(serial), 0) FROM category WHERE "navGroupId" IS NULL))::int AS n`,
    );
    return n;
  }

  private async assertGroupNameFree(m: EntityManager, name: string, exceptId: number) {
    const [taken] = await m.query(
      `SELECT name FROM nav_group WHERE lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) = $1 AND id <> $2 LIMIT 1`,
      [nameKey(name), exceptId],
    );
    if (taken) throw new ConflictException(`There is already a menu group called "${taken.name}".`);
  }

  private async findGroup(m: EntityManager, id: number) {
    const [row] = await m.query('SELECT id, name, slug, aliases, serial, "hideInMenu" FROM nav_group WHERE id = $1', [
      id,
    ]);
    if (!row) throw new NotFoundException('That menu group no longer exists.');
    return row as { id: number; name: string; slug: string; aliases: string[]; serial: number; hideInMenu: boolean };
  }

  private async findSeries(m: EntityManager, id: number) {
    const [row] = await m.query(
      'SELECT id, name, slug, aliases, serial, filename, "navGroupId", "hideInMenu" FROM category WHERE id = $1',
      [id],
    );
    if (!row) throw new NotFoundException('That series no longer exists.');
    return row as {
      id: number;
      name: string;
      slug: string | null;
      aliases: string[];
      serial: number;
      filename: string | null;
      navGroupId: number | null;
      hideInMenu: boolean;
    };
  }

  private async findCategory(m: EntityManager, id: number) {
    const [row] = await m.query('SELECT id, name, "categoryId" FROM "sub-category" WHERE id = $1', [id]);
    if (!row) throw new NotFoundException('That category no longer exists.');
    return row as { id: number; name: string; categoryId: number | null };
  }

  private async findType(m: EntityManager, id: number) {
    const [row] = await m.query('SELECT id, name, "categoryId", "navLabelId" FROM "sub-sub-category" WHERE id = $1', [
      id,
    ]);
    if (!row) throw new NotFoundException('That product type no longer exists.');
    return row as TypeRow;
  }

  private async findLabel(m: EntityManager, id: number): Promise<LabelRow> {
    const [row] = await m.query(
      'SELECT id, name, "sortOrder", "isDefault", "subCategoryId" FROM nav_label WHERE id = $1',
      [id],
    );
    if (!row) throw new NotFoundException('That label no longer exists.');
    return row;
  }
}

/* -------------------------------------------------------------------- */

function groupBy<T>(rows: T[], key: (row: T) => any): Map<any, T[]> {
  const map = new Map<any, T[]>();
  for (const row of rows) {
    const k = key(row);
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(row);
  }
  return map;
}

function checked<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof MenuInputError) throw new BadRequestException(e.message);
    throw e;
  }
}

function checkedBool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new BadRequestException(`${field} must be true or false.`);
  return value;
}

function checkedId(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new BadRequestException(`${field} must be an id.`);
  }
  return value;
}

// A picture link from the image uploader (or empty for none).
function checkedImage(value: unknown): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 1000 || !/^https?:\/\//i.test(value.trim())) {
    throw new BadRequestException('The picture must be a web link (http or https).');
  }
  return value.trim();
}

function assertLabelNameFree(own: LabelRow[], name: string, exceptId: number, categoryName: string) {
  const taken = own.find((l) => l.id !== exceptId && nameKey(l.name) === nameKey(name));
  if (taken) throw new ConflictException(`"${categoryName}" already has a label called "${taken.name}".`);
}

function pickSeries(s: any) {
  return {
    name: s.name,
    slug: s.slug,
    filename: s.filename,
    navGroupId: s.navGroupId,
    hideInMenu: s.hideInMenu,
  };
}
