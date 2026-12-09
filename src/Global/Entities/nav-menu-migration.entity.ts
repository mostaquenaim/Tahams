/* eslint-disable prettier/prettier */
import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

// One row per one-time menu data migration that has run
// (src/Admin/menu/menu-migration.ts), so it never runs twice.
@Entity('nav_menu_migration')
export class NavMenuMigrationEntity {
  @PrimaryColumn({ type: 'varchar', length: 40 })
  name: string;

  @CreateDateColumn({ type: 'timestamptz' })
  ranAt: Date;
}
