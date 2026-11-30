/* eslint-disable prettier/prettier */
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { ProductEntity } from './product.entity';
import { ProductColorEntity } from './product-color.entity';
import { SizeEntity } from './size.entity';
import { SubSubCategoryEntity } from './subSubCategory.entity';

// One sellable thing: product x colour x category (gender line, e.g.
// "T-Shirt, Men") x size. It is the future home of stock and of an optional
// per-variant price.
//
// Phase 1 of the product-variants rollout (see docs/PRODUCT_VARIANTS.md):
// a shadow copy of product_size_category, one variant per (category, size)
// row, kept equal by VariantSyncService. Nothing reads it yet, so the old
// table stays the source of truth.
//
// Every foreign key CASCADEs: the variant mirrors a product_size_category
// row, and that row already blocks deleting its product (deleted first by
// deleteProductById), size or category. A variant must never block a delete
// the old table allows.
@Entity('product_variant')
// Postgres treats NULLs as distinct, so this only guards rows whose category
// and size are both set; VariantSyncService serialises writes with an
// advisory lock and plans exactly one variant per key for the rest.
@Index(['productColor', 'category', 'size'], { unique: true })
@Index(['product'])
export class ProductVariantEntity {
  @PrimaryGeneratedColumn()
  id: number;

  // Denormalised from productColor.product so stock / price lookups by
  // product need no join.
  @ManyToOne(() => ProductEntity, { nullable: false, onDelete: 'CASCADE' })
  product: ProductEntity;

  @ManyToOne(() => ProductColorEntity, { nullable: false, onDelete: 'CASCADE' })
  productColor: ProductColorEntity;

  @ManyToOne(() => SubSubCategoryEntity, {
    nullable: true,
    onDelete: 'CASCADE',
  })
  category: SubSubCategoryEntity | null;

  @ManyToOne(() => SizeEntity, { nullable: true, onDelete: 'CASCADE' })
  size: SizeEntity | null;

  @Column({ type: 'varchar', nullable: true })
  sku: string | null;

  // BDT. NULL = use product.sellingPrice. Discount and VAT always stay on the
  // product, so the line formula is unchanged:
  //   ceil(((priceOverride ?? sellingPrice) - discount + vat) * qty)
  // Never written by the sync, so an admin's value survives product edits.
  @Column({ type: 'int', nullable: true })
  priceOverride: number | null;

  // Same meaning as product_size_category.quantity today.
  @Column({ default: 0 })
  stock: number;

  @CreateDateColumn({ type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt: Date;
}
