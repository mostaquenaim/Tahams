import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { updateReturning } from 'src/Variants/sql';
import {
  AttributeInputError,
  AttributeKind,
  KINDS,
  Usage,
  colorCodeKey,
  deleteBlocker,
  nameKey,
  parseColorCode,
  parseName,
} from './attribute-rules';

// Colours, sizes and fabrics (docs/ATTRIBUTES.md). Every write runs in a
// transaction holding a per-kind lock, so two admins saving "Red" at the
// same moment can't both get past the duplicate check.

// (attribute id, product id) for every product that uses an attribute,
// hidden and combined products included.
//   - colours: also a colour removed from a product (retired product_color):
//     its variants are on old order lines, and the database refuses
//     (RESTRICT) to delete a colour they point at.
//   - sizes: listings and LIVE variants only. A size only retired variants
//     had may go; those variants go with it (CASCADE), and their old order
//     lines keep the size name (docs/PRODUCT_VARIANTS.md).
const USES: Record<AttributeKind, string> = {
  colors: `SELECT "colorId" AS "attrId", id AS "productId" FROM product WHERE "colorId" IS NOT NULL
           UNION SELECT "colorId", "productId" FROM product_color WHERE "colorId" IS NOT NULL`,
  sizes: `SELECT "sizeId" AS "attrId", "productId" FROM product_size_category
            WHERE "sizeId" IS NOT NULL AND "productId" IS NOT NULL
          UNION SELECT "sizeId", "productId" FROM product_variant
            WHERE "sizeId" IS NOT NULL AND NOT retired`,
  fabrics: `SELECT "fabricId" AS "attrId", id AS "productId" FROM product WHERE "fabricId" IS NOT NULL`,
};

// SQL twin of nameKey(): trim, one space between words, lower case.
const NAME_KEY_SQL = `lower(regexp_replace(btrim(name), '\\s+', ' ', 'g'))`;

export interface AttributeRow {
  id: number;
  name: string;
  colorCode?: string | null;
  productCount: number;
}

@Injectable()
export class AttributesService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  /** Every attribute of this kind, with how many products use it. */
  async list(kind: AttributeKind): Promise<AttributeRow[]> {
    const { table } = KINDS[kind];
    const rows = await this.ds.query(
      `SELECT a.id, a.name${kind === 'colors' ? ', a."colorCode"' : ''},
              COALESCE(u.n, 0)::int AS "productCount"
         FROM "${table}" a
         LEFT JOIN (SELECT "attrId", count(DISTINCT "productId") AS n
                      FROM (${USES[kind]}) x GROUP BY "attrId") u ON u."attrId" = a.id
        ORDER BY ${kind === 'sizes' ? 'a.id' : 'lower(a.name), a.id'}`,
    );
    return rows.map((r) => ({ ...r, id: Number(r.id), productCount: Number(r.productCount) }));
  }

  async create(kind: AttributeKind, body: { name?: unknown; colorCode?: unknown }) {
    return this.write(kind, async (m) => {
      const name = this.checked(() => parseName(body?.name, kind));
      const colorCode =
        kind === 'colors' ? this.checked(() => parseColorCode(body?.colorCode)) : undefined;
      await this.assertNameFree(m, kind, name, null);
      if (colorCode !== undefined) await this.assertCodeFree(m, colorCode, null);
      const { table } = KINDS[kind];
      const [row] = await m.query(
        kind === 'colors'
          ? `INSERT INTO "${table}" (name, "colorCode") VALUES ($1, $2) RETURNING id, name, "colorCode"`
          : `INSERT INTO "${table}" (name) VALUES ($1) RETURNING id, name`,
        kind === 'colors' ? [name, colorCode] : [name],
      );
      return { ...row, id: Number(row.id), productCount: 0 };
    });
  }

  /**
   * Rename (and for a colour, change its code). Products keep using it: they
   * point at its id. A size's old cart and order lines that don't point at a
   * variant find it by NAME, so those lines get the new name too.
   */
  async update(kind: AttributeKind, id: number, body: { name?: unknown; colorCode?: unknown }) {
    return this.write(kind, async (m) => {
      const current = await this.find(m, kind, id);
      const name =
        body?.name === undefined ? current.name : this.checked(() => parseName(body.name, kind));
      // An unchanged name is fine even if an older duplicate exists.
      if (nameKey(name) !== nameKey(current.name)) {
        await this.assertNameFree(m, kind, name, id);
      }
      let colorCode: string | undefined;
      if (kind === 'colors') {
        colorCode =
          body?.colorCode === undefined
            ? current.colorCode
            : this.checked(() => parseColorCode(body.colorCode, current.colorCode));
        if (colorCodeKey(colorCode) !== colorCodeKey(current.colorCode)) {
          await this.assertCodeFree(m, colorCode, id);
        }
      }
      const { table } = KINDS[kind];
      await m.query(
        kind === 'colors'
          ? `UPDATE "${table}" SET name = $2, "colorCode" = $3 WHERE id = $1`
          : `UPDATE "${table}" SET name = $2 WHERE id = $1`,
        kind === 'colors' ? [id, name, colorCode] : [id, name],
      );
      let legacyLinesRenamed = 0;
      if (kind === 'sizes' && name !== current.name) {
        const renamed = await updateReturning(
          m,
          `UPDATE cart SET size = $2 WHERE "variantId" IS NULL AND btrim(size) = $1 RETURNING id`,
          [current.name, name],
        );
        legacyLinesRenamed = renamed.length;
      }
      const usage = await this.usage(m, kind, id);
      return {
        row: {
          id,
          name,
          ...(kind === 'colors' ? { colorCode } : {}),
          productCount: usage.products,
        },
        before: { name: current.name, ...(kind === 'colors' ? { colorCode: current.colorCode } : {}) },
        legacyLinesRenamed,
      };
    });
  }

  /** Delete one nothing uses; otherwise 409 naming who uses it. */
  async remove(kind: AttributeKind, id: number) {
    return this.write(kind, async (m) => {
      const current = await this.find(m, kind, id);
      const blocker = deleteBlocker(kind, current.name, await this.usage(m, kind, id));
      if (blocker) throw new ConflictException(blocker);
      try {
        await m.query(`DELETE FROM "${KINDS[kind].table}" WHERE id = $1`, [id]);
      } catch (e: any) {
        // A row we don't count still points at it: the database refuses.
        if (e?.code === '23503') {
          throw new ConflictException(
            `Can't delete the ${KINDS[kind].one} "${current.name}": something still uses it.`,
          );
        }
        throw e;
      }
      return { id, name: current.name };
    });
  }

  /** Who uses it: how many products, and a few names. */
  async usage(m: EntityManager, kind: AttributeKind, id: number): Promise<Usage> {
    const rows = await m.query(
      `SELECT p.id, p.name, count(*) OVER ()::int AS total
         FROM product p
        WHERE p.id IN (SELECT "productId" FROM (${USES[kind]}) x WHERE "attrId" = $1)
        ORDER BY p."mergedIntoId" NULLS FIRST, p.name, p.id
        LIMIT 3`,
      [id],
    );
    return {
      products: rows.length ? Number(rows[0].total) : 0,
      examples: rows.map((r) => r.name || `#${r.id}`),
    };
  }

  private async write<T>(kind: AttributeKind, work: (m: EntityManager) => Promise<T>) {
    return this.ds.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`attributes:${kind}`]);
      return work(m);
    });
  }

  private checked<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof AttributeInputError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  private async find(m: EntityManager, kind: AttributeKind, id: number) {
    const [row] = await m.query(`SELECT * FROM "${KINDS[kind].table}" WHERE id = $1`, [id]);
    if (!row) throw new NotFoundException(`That ${KINDS[kind].one} no longer exists.`);
    return row as { id: number; name: string; colorCode?: string };
  }

  private async assertNameFree(m: EntityManager, kind: AttributeKind, name: string, exceptId: number | null) {
    const [taken] = await m.query(
      `SELECT name FROM "${KINDS[kind].table}" WHERE ${NAME_KEY_SQL} = $1 AND id <> $2 LIMIT 1`,
      [nameKey(name), exceptId ?? 0],
    );
    if (taken) {
      throw new ConflictException(
        `There is already a ${KINDS[kind].one} called "${taken.name}". Names must be different, whatever the capitals.`,
      );
    }
  }

  private async assertCodeFree(m: EntityManager, code: string, exceptId: number | null) {
    const [taken] = await m.query(
      `SELECT name FROM colors
        WHERE lower(regexp_replace(btrim("colorCode"), '^#', '')) = $1 AND id <> $2 LIMIT 1`,
      [colorCodeKey(code), exceptId ?? 0],
    );
    if (taken) {
      throw new ConflictException(`The colour "${taken.name}" already has the code ${code}.`);
    }
  }
}
