/* eslint-disable prettier/prettier */
import { Entity, Column, PrimaryGeneratedColumn, OneToMany, ManyToOne, JoinColumn, Index } from 'typeorm';
import { SubCategoryEntity } from './subCategory.entity';
import { BannerEntity } from './banner.entity';
import { NavGroupEntity } from './nav-group.entity';

// A series (admin name). Its menu fields (slug, aliases, group, hideInMenu)
// are managed through src/Admin/menu (docs/MENU.md).

@Entity('category')
export class CategoryEntity {
    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    name: string

    @Column({ default: 0 })
    serial: number

    @Column({ nullable: true })
    filename: string

    @Column({ default: false })
    isGenderVaried: boolean

    @Column({ default: true })
    isForMen: boolean

    @Column({ default: true })
    isForWomen: boolean

    // Its page: /categories/<slug>. Set when the series is created (and
    // filled in at boot for older rows); follows the name on a rename.
    @Index('UQ_category_slug', { unique: true })
    @Column({ type: 'varchar', length: 80, nullable: true })
    slug: string | null

    // Old slugs, so earlier links keep working after a rename.
    @Column('text', { array: true, default: () => "'{}'" })
    aliases: string[]

    // Shown in the site menu? (Its own page opens either way.)
    @Column({ default: false })
    hideInMenu: boolean

    @Column({ nullable: true })
    navGroupId: number | null

    // Optional menu group it is listed under.
    @ManyToOne(() => NavGroupEntity, (group) => group.series, { nullable: true, onDelete: 'SET NULL' })
    @JoinColumn({ name: 'navGroupId' })
    navGroup: NavGroupEntity | null

    @OneToMany(() => SubCategoryEntity, (sub) => sub.category)
    subs: SubCategoryEntity[]

    @OneToMany(() => BannerEntity, (banner) => banner.category)
    banners: BannerEntity[]
}
