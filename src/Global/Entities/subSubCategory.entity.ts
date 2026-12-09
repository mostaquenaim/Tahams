/* eslint-disable prettier/prettier */
import { Entity, Column, PrimaryGeneratedColumn, ManyToMany, ManyToOne, OneToMany, JoinColumn } from 'typeorm';
import { NavLabelEntity } from './nav-label.entity';
import { ProductEntity } from './product.entity';
import { CategoryEntity } from './category.entity';
import { SubCategoryEntity } from './subCategory.entity';
import { ProductSizeCategoryEntity } from './productSizeCategory.entity';
import { CartsEntity } from './cart.entity';
import { GenderEntity } from './gender.entity';
import { NewArrivalEntity } from './new-arrival.entity';

@Entity('sub-sub-category')
export class SubSubCategoryEntity {

    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    name: string;

    @Column({ nullable: true })
    filename: string;

    @Column({ default: false })
    isEnablePremium: boolean

    @Column({ default: false })
    isPremium: boolean

    @Column({ default: false })
    isRegular: boolean

    @Column({ default: false })
    isDisabled: boolean

    // relations
    // relations
    // relations
    @ManyToOne(() => GenderEntity, (gender) => gender.subSubs)
    gender: GenderEntity

    @ManyToOne(() => SubCategoryEntity, (category) => category.subSubs)
    category: SubCategoryEntity

    // Menu label it is listed under (docs/MENU.md). Only counts while the
    // label belongs to this type's own category; otherwise (or when null)
    // the type is under that category's default label. (isPremium /
    // isRegular above are the old Elite/Regular flags: no longer read.)
    @Column({ nullable: true })
    navLabelId: number | null

    @ManyToOne(() => NavLabelEntity, (label) => label.types, { nullable: true, onDelete: 'SET NULL' })
    @JoinColumn({ name: 'navLabelId' })
    navLabel: NavLabelEntity | null

    @OneToMany(() => ProductSizeCategoryEntity, (psc) => psc.category)
    pscs: ProductSizeCategoryEntity[]

    @OneToMany(() => CartsEntity, (cart) => cart.category)
    carts: CartsEntity[]

    @OneToMany(() => NewArrivalEntity, (arrive) => arrive.subsub)
    arrivals: NewArrivalEntity[]
}
