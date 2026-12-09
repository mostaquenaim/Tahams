import { BadRequestException, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { updateReturning } from 'src/Variants/sql';
import { MenuMigration } from '../menu/menu-migration';

// The "Kids" / "Toddler" badge on a product's photos is the product's own
// setting (product."ageBadge": 'kids', 'toddler' or null), chosen on the
// product form. It used to be guessed in the storefront from the names of
// the product's types, categories and series; that guess now only
// pre-selects the form's choice (frontend utils/storeLabels.js) and, once,
// fills it for the products that existed before (below).

export type AgeBadge = 'kids' | 'toddler' | null;

/** A product form's value: 'kids', 'toddler', or none ('' / null / 'none'). */
export function parseAgeBadge(value: unknown): AgeBadge {
  if (value === null || value === '' || value === 'none') return null;
  if (value === 'kids' || value === 'toddler') return value;
  throw new BadRequestException('The badge must be Kids, Toddler or none.');
}

const MIGRATION = 'age-badge-v1';
const LOCK = 'age-badge-migration';

// Postgres word boundaries (\m \M): the storefront's old rule, without the
// "Little Star" part (kids and toddler items now share that series).
const KIDS = String.raw`\mkids?\M`;
const TODDLER = String.raw`\mtoddlers?\M`;

/**
 * Runs once (marker row in nav_menu_migration): every product without a
 * badge gets the one its product types' names point to, as the storefront
 * showed until now. A product that points to both gets Kids; they are
 * logged so an admin can check them. Never throws.
 */
@Injectable()
export class AgeBadgeMigration implements OnApplicationBootstrap {
  private readonly logger = new Logger('AgeBadgeMigration');

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly menuMigration: MenuMigration,
  ) {}

  async onApplicationBootstrap() {
    try {
      // After the menu's one-time move: it gives the kids series the names
      // ("Kids - Boys", "Toddler - Girls") this reads. Safe to call twice.
      await this.menuMigration.run();
      await this.run();
    } catch (err: any) {
      this.logger.error(`Age badge fill FAILED (nothing was changed): ${err?.message}`, err?.stack);
    }
  }

  async run(): Promise<{ kids: number; toddler: number; both: number[] } | null> {
    return this.ds.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [LOCK]);
      const [done] = await m.query('SELECT 1 FROM nav_menu_migration WHERE name = $1', [MIGRATION]);
      if (done) return null;
      const rows: { id: number; ageBadge: string; both: boolean }[] = await updateReturning(
        m,
        `WITH found AS (
           SELECT x."productId" AS id,
                  bool_or(t.name ~* $1 OR s.name ~* $1 OR COALESCE(c.name, '') ~* $1) AS kids,
                  bool_or(t.name ~* $2 OR s.name ~* $2 OR COALESCE(c.name, '') ~* $2) AS toddler
             FROM product_size_category x
             JOIN "sub-sub-category" t ON t.id = x."categoryId"
             JOIN "sub-category" s ON s.id = t."categoryId"
             LEFT JOIN category c ON c.id = s."categoryId"
            GROUP BY x."productId")
         UPDATE product p
            SET "ageBadge" = CASE WHEN f.kids THEN 'kids' ELSE 'toddler' END
           FROM found f
          WHERE p.id = f.id AND p."ageBadge" IS NULL AND (f.kids OR f.toddler)
         RETURNING p.id, p."ageBadge", (f.kids AND f.toddler) AS both`,
        [KIDS, TODDLER],
      );
      await m.query('INSERT INTO nav_menu_migration (name) VALUES ($1)', [MIGRATION]);
      const result = {
        kids: rows.filter((r) => r.ageBadge === 'kids').length,
        toddler: rows.filter((r) => r.ageBadge === 'toddler').length,
        both: rows.filter((r) => r.both).map((r) => r.id).sort((a, b) => a - b),
      };
      this.logger.warn(
        `Age badges filled: ${result.kids} Kids, ${result.toddler} Toddler.` +
          (result.both.length
            ? ` ${result.both.length} products are listed under both kids and toddler types and got Kids - check them: ids ${result.both.join(', ')}.`
            : ''),
      );
      return result;
    });
  }
}
