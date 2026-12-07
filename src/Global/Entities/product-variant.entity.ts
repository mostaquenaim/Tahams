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

// One sellable thing: product x colour x size. It holds the STOCK, shared by
// every product type the product is listed in, and an optional price for
// that size (docs/PRODUCT_VARIANTS.md, phase 2).
//
// History: in phase 1 a variant was a shadow copy of one
// product_size_category row (product x category x size). Phase 2's start-up
// migration (VariantStockService) turns those into product x colour x size
// rows with categoryId NULL. `category` is kept only so that migration can
// recognise phase-1 rows; new rows never set it.
//
// Every foreign key CASCADEs, so deleting a product, size or colour is never
// blocked by its variants. Order lines keep their own copy of what was
// ordered (cart.ProductName/size/unitPrice), and cart.variant is SET NULL.
@Entity('product_variant')
// Phase 1's key. Harmless now (phase-2 rows have no category).
@Index(['productColor', 'category', 'size'], { unique: true })
// Phase 2's key: one variant per colour and size. Partial, so phase-1 rows
// (category set) can never block creating it at boot. Postgres treats NULLs
// as distinct, hence the second index for the size-less variant. TypeORM
// 0.3 compares indexes by name/columns/uniqueness only, so synchronize
// leaves these alone on later boots.
@Index('UQ_product_variant_colour_size', ['productColor', 'size'], {
  unique: true,
  where: '"categoryId" IS NULL AND "sizeId" IS NOT NULL',
})
@Index('UQ_product_variant_colour_nosize', ['productColor'], {
  unique: true,
  where: '"categoryId" IS NULL AND "sizeId" IS NULL',
})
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
  //   ceil(((priceOverride ?? sellingPrice) - discount% + vat%) * qty)
  // The admin form sets one price per size, the same for every colour.
  @Column({ type: 'int', nullable: true })
  priceOverride: number | null;

  // Units left. 0 = sold out.
  @Column({ default: 0 })
  stock: number;

  // No longer sold (the admin removed this size or colour). Kept, not
  // deleted, because order lines point at it; its stock is 0. Saving the
  // size/colour again revives it.
  @Column({ default: false })
  retired: boolean;

  @CreateDateColumn({ type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt: Date;
}
