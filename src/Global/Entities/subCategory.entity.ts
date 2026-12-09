/* eslint-disable prettier/prettier */
import { Entity, Column, PrimaryGeneratedColumn, ManyToMany, ManyToOne, OneToMany } from 'typeorm';
import { ProductEntity } from './product.entity';
import { CategoryEntity } from './category.entity';
import { SubSubCategoryEntity } from './subSubCategory.entity';
import { NavLabelEntity } from './nav-label.entity';

@Entity('sub-category')
export class SubCategoryEntity {
    
    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    name: string;

    @Column({ nullable: true })
    filename: string;

    @Column({ default: false })
    isEnablePremium: boolean
    
    @Column({ default: false })
    isDisabled: boolean

    @ManyToOne(() => CategoryEntity, (category) => category.subs)
    category: CategoryEntity

    @OneToMany(() => SubSubCategoryEntity, (subSubs) => subSubs.category)
    subSubs: SubSubCategoryEntity

    // Menu labels ("Elite", "Regular"), docs/MENU.md. (isEnablePremium
    // above is the old Elite/Regular switch: no longer read, kept so the
    // column and its data stay.)
    @OneToMany(() => NavLabelEntity, (label) => label.subCategory)
    navLabels: NavLabelEntity[]
}
