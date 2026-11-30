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
import { ColorEntity } from './colors.entity';

// One colour a product is sold in. Its variants (size x category) hang off it.
//
// Phase 1 of the product-variants rollout (see docs/PRODUCT_VARIANTS.md):
// every product has exactly one of these, mirrored from product.color by
// VariantSyncService. Nothing reads it yet.
//
// Deliberately NO inverse relation on ProductEntity / ColorEntity: adding one
// would make `synchronize` touch those tables. This entity only creates its
// own table.
@Entity('product_color')
@Index(['product', 'sortOrder'])
export class ProductColorEntity {
  @PrimaryGeneratedColumn()
  id: number;

  // CASCADE: deleteProductById() deletes the product row directly, so its
  // colours (and their variants) must go with it rather than block it.
  @ManyToOne(() => ProductEntity, { nullable: false, onDelete: 'CASCADE' })
  product: ProductEntity;

  // Nullable: a product saved without a colour still gets a row, so its
  // variants have a parent. CASCADE mirrors product.color: a colour can only
  // be deleted once no product uses it, and then no mirror row uses it either.
  @ManyToOne(() => ColorEntity, { nullable: true, onDelete: 'CASCADE' })
  color: ColorEntity | null;

  @Column({ default: 0 })
  sortOrder: number;

  @CreateDateColumn({ type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt: Date;
}
