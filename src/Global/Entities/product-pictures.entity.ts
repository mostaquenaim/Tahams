/* eslint-disable prettier/prettier */
import { Entity, Column, PrimaryGeneratedColumn, ManyToOne } from 'typeorm';
import { ProductEntity } from './product.entity';
import { ProductColorEntity } from './product-color.entity';

@Entity('product-pictures')
export class ProductPictureEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  filename: string;

  @Column({ nullable: true })
  thumb: string;

  @Column({ default: false })
  isThumbnail: boolean;

  @Column({ default: false })
  isFeatured: boolean;

  // @ManyToOne(() => ColorEntity, (color) => color.productPictures)
  // color: ColorEntity

  @ManyToOne(() => ProductEntity, (product) => product.productPictures)
  product: ProductEntity;

  // The colour this picture shows (phase 2). NULL = the product's pictures
  // as before: shown for every colour that has none of its own.
  @ManyToOne(() => ProductColorEntity, { nullable: true, onDelete: 'SET NULL' })
  productColor: ProductColorEntity | null;

  // Order within its colour (lowest first; the first is the colour's main
  // photo).
  @Column({ default: 0 })
  sortOrder: number;
}
