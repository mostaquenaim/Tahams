/* eslint-disable prettier/prettier */
import { Column, Entity, Index, OneToMany, PrimaryGeneratedColumn } from 'typeorm';
import { CategoryEntity } from './category.entity';

// A menu group ("Men", "Lumina by Tahams"): an optional heading in the site
// menu that holds several series. Managed on the admin "Menu groups" page
// (docs/MENU.md). Its page /categories/<slug> lists the products of its
// series; links using an old slug (aliases) keep working.
@Entity('nav_group')
export class NavGroupEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 40 })
  name: string;

  @Index('UQ_nav_group_slug', { unique: true })
  @Column({ type: 'varchar', length: 80 })
  slug: string;

  // Old slugs (after a rename, or "women" for "Lumina by Tahams").
  @Column('text', { array: true, default: () => "'{}'" })
  aliases: string[];

  // Position in the menu's top row, shared with series that have no group.
  @Column({ default: 0 })
  serial: number;

  @Column({ default: false })
  hideInMenu: boolean;

  @OneToMany(() => CategoryEntity, (series) => series.navGroup)
  series: CategoryEntity[];
}
