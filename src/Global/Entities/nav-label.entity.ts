/* eslint-disable prettier/prettier */
import { Column, Entity, Index, JoinColumn, ManyToOne, OneToMany, PrimaryGeneratedColumn } from 'typeorm';
import { SubCategoryEntity } from './subCategory.entity';
import { SubSubCategoryEntity } from './subSubCategory.entity';

// A heading inside one category of the site menu ("Elite", "Regular",
// "Printed"), docs/MENU.md. A category with labels lists its product types
// under them; exactly one label is the default and takes every type that
// has no label of its own. A category without labels is one plain list.
@Entity('nav_label')
// At most one default per category (the service keeps it exactly one).
@Index('UQ_nav_label_default', ['subCategoryId'], { unique: true, where: '"isDefault" = true' })
export class NavLabelEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 40 })
  name: string;

  @Column({ default: 0 })
  sortOrder: number;

  @Column({ default: false })
  isDefault: boolean;

  @Column()
  subCategoryId: number;

  @ManyToOne(() => SubCategoryEntity, (sub) => sub.navLabels, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'subCategoryId' })
  subCategory: SubCategoryEntity;

  @OneToMany(() => SubSubCategoryEntity, (type) => type.navLabel)
  types: SubSubCategoryEntity[];
}
