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

// One colour a product is sold in. Its variants (one per size) hang off it,
// and so can product pictures (productPicture.productColor).
//
// Products made before phase 2 have exactly one, carrying product.color
// (NULL when the product has no colour). product.color keeps pointing at the
// FIRST colour (lowest sortOrder), so everything that reads it still works.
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
  // variants have a parent. RESTRICT (phase 2): the variants under this row
  // hold real stock, so deleting a colour some product is sold in must be
  // refused, never take that stock with it (product.color already refuses).
  @ManyToOne(() => ColorEntity, { nullable: true, onDelete: 'RESTRICT' })
  color: ColorEntity | null;

  @Column({ default: 0 })
  sortOrder: number;

  // The admin removed this colour. Kept, because its variants are on order
  // lines; all its variants are retired too.
  @Column({ default: false })
  retired: boolean;

  @CreateDateColumn({ type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt: Date;
}
