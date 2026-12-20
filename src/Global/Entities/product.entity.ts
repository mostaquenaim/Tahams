/* eslint-disable prettier/prettier */
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  OneToMany,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ColorEntity } from './colors.entity';
import { CartsEntity } from './cart.entity';
import { WishEntity } from './wish.entity';
import { ProductPictureEntity } from './product-pictures.entity';
import { ProductSizeCategoryEntity } from './productSizeCategory.entity';
import { FabricEntity } from './fabrics.entity';
import { ViewProductEntity } from './viewProduct.entity';
// import { CouponEntity } from './coupon.entity';

@Entity('product')
export class ProductEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  name: string;

  @Column()
  serialNo: string;

  @Column({ nullable: true })
  productId: string;

  @Column({ nullable: true })
  note: string;

  @Column({ nullable: true })
  purchaseDate: Date;

  @Column({ default: 0 })
  vatPercentage: number;

  // The product's OWN discount (docs/DISCOUNTS.md), live between
  // discountStartsAt and discountEndsAt (NULL = open). The shopper gets the
  // highest live one of this and its product types' (typeDiscounts), never
  // both: src/Pricing/discounts.ts bestDiscount.
  @Column({ default: 0 })
  discountPercentage: number;

  @Column({ type: 'timestamptz', nullable: true })
  discountStartsAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  discountEndsAt: Date | null;

  // Copy of the discounts of the product types it is listed in:
  // [{ typeId, percent, startsAt, endsAt }] (ISO, UTC), only those above 0.
  // Kept up to date by refreshProductSummaries, so every page and checkout
  // read it from the product row.
  @Column({ type: 'jsonb', default: () => "'[]'" })
  typeDiscounts: { typeId: number; percent: number; startsAt: string | null; endsAt: string | null }[];

  @Column({ default: 0 })
  buyingPrice: number;

  @Column({ default: 0 })
  sellingPrice: number;

  // Summary of the product's variants for product cards (lists don't load
  // the variants). Kept up to date by refreshProductSummaries
  // (src/Variants/product-summary.ts) wherever colours or prices change,
  // and at start-up (docs/PRODUCT_VARIANTS.md).
  // Colours the product is sold in (cards send several to the product page
  // instead of "Quick add").
  @Column({ default: 1 })
  colourCount: number;

  // Those colours (colors.id, sorted), for the shop's colour filter.
  @Column('int', { array: true, default: () => "'{}'" })
  colourIds: number[];

  // Lowest / highest base price over its sizes (before discount and VAT),
  // only when some size has its own price; NULL = every size costs
  // sellingPrice.
  @Column({ type: 'int', nullable: true })
  priceFrom: number | null;

  @Column({ type: 'int', nullable: true })
  priceTo: number | null;

  // Combined into another product (docs/COMBINE_PRODUCTS.md): its colours,
  // stock, listings, order lines and wishes now belong to that product; this
  // row is kept (hidden) so its old link can redirect there. NULL = a normal
  // product. Plain id, not a relation, so synchronize only adds two columns.
  @Column({ type: 'int', nullable: true })
  mergedIntoId: number | null;

  @Column({ type: 'timestamp', nullable: true })
  mergedAt: Date | null;

  @Column({ nullable: true })
  tags: string;

  @Column()
  description: string;

  @Column({ nullable: true })
  longDescription: string;

  @Column({ default: true })
  ifStock: boolean;

  @Column({ nullable: true })
  filename: string;

  @Column({ nullable: true })
  thumbImage: string;

  @Column({ default: false })
  publishable: boolean;

  // Badge on the product's photos (storefront): 'kids', 'toddler' or none.
  // Set on the product form; filled once for existing products from their
  // product types (src/Admin/age-badge).
  @Column({ type: 'varchar', length: 10, nullable: true })
  ageBadge: 'kids' | 'toddler' | null;

  // Place on the storefront's category and product type pages: higher comes
  // first, equal numbers newest first. Set on the product form.
  @Column({ default: 0 })
  displayPriority: number;

  @Column({ default: 0 })
  totalViews: number;

  @Column({ default: 0 })
  salesCount: number;

  // Timestamp columns
  @CreateDateColumn({ type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updateAt: Date;

  // relations
  // relations
  // relations
  @ManyToOne(() => ColorEntity, (color) => color.products)
  color: ColorEntity;

  @ManyToOne(() => FabricEntity, (fabric) => fabric.products)
  fabric: FabricEntity;

  @OneToMany(
    () => ProductPictureEntity,
    (productPicture) => productPicture.product,
  )
  productPictures: ProductPictureEntity[];

  @OneToMany(() => ProductSizeCategoryEntity, (psc) => psc.product)
  pscs: ProductSizeCategoryEntity[];

  @OneToMany(() => CartsEntity, (cart) => cart.product)
  carts: CartsEntity[];

  @OneToMany(() => WishEntity, (wish) => wish.product)
  wishes: WishEntity[];

  @OneToMany(() => ViewProductEntity, (view) => view.product)
  views: ViewProductEntity[];

  // @OneToMany(() => NewArrivalEntity, (arrive) => arrive.product)
  // arrivals: NewArrivalEntity[]
}
