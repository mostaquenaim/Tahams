/* eslint-disable prettier/prettier */
import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

// One row per one-time menu data migration that has run
// (src/Admin/menu/menu-migration.ts), so it never runs twice. Also used by
// age-badge.ts ('age-badge-v1') and the home slider ('hero-slides-v1').
@Entity('nav_menu_migration')
export class NavMenuMigrationEntity {
  @PrimaryColumn({ type: 'varchar', length: 40 })
  name: string;

  @CreateDateColumn({ type: 'timestamptz' })
  ranAt: Date;
}
