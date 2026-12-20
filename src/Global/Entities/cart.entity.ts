/* eslint-disable prettier/prettier */
import { Entity, Column, PrimaryGeneratedColumn, ManyToOne, OneToMany} from 'typeorm';
import { UserEntity } from './user.entity';
import { ProductEntity } from './product.entity';
import { BuyingHistoryEntity } from './buyingHistory.entity';
import { CouponEntity } from './coupon.entity';
import { SubSubCategoryEntity } from './subSubCategory.entity';
import { ReturnEntity } from './return.entity';
import { ProductVariantEntity } from './product-variant.entity';

@Entity('cart')
export class CartsEntity {

    @PrimaryGeneratedColumn()
    id: number;

    @Column({nullable:true})
    uniqueId: string

    @Column({nullable:true})
    size: string

    @Column({nullable:true})
    maleSize: string

    @Column({nullable:true})
    femaleSize: string

    @Column()
    Quantity: number

    @Column()
    ProductName: string
    
    @Column({ default: () => 'CURRENT_TIMESTAMP' })
    created_at: Date;

    @Column({default:false})
    isBought: boolean

    @Column({default:0})
    totalPrice: number

    // Units this line took from stock when the order was placed. NULL for
    // lines ordered before this was recorded (the old checkout sometimes
    // sold without taking stock), so those are never put back automatically.
    @Column({ type: 'int', nullable: true })
    stockTakenQuantity: number | null

    // Units of this line already put back in stock (cancel, return, order
    // deleted, approved return request). Never more than stockTakenQuantity,
    // so nothing is put back twice.
    @Column({ type: 'int', default: 0 })
    restockedQuantity: number

    // The line as it was ordered, saved at checkout. Quantity/totalPrice go
    // down when items are cancelled or returned; these never change. NULL for
    // lines ordered before they were saved (see order-totals.ts).
    @Column({ type: 'int', nullable: true })
    orderedQuantity: number | null

    @Column({ type: 'int', nullable: true })
    orderedTotalPrice: number | null

    // One unit's price at checkout (price - discount + vat). Whole taka for
    // lines ordered since unit prices were rounded up (order-totals.ts
    // chargedUnitPriceOf); older lines hold the unrounded price.
    @Column({ type: 'double precision', nullable: true })
    unitPrice: number | null

    // One unit's price at checkout WITHOUT the discount (price + vat, whole
    // taka): what the admin and customer order pages strike through next to
    // unitPrice.
    // NULL for lines ordered before this was saved.
    @Column({ type: 'int', nullable: true })
    regularUnitPrice: number | null

    // The discount that won at checkout (docs/DISCOUNTS.md): its percent and
    // where it came from ('product' or 'type'). NULL on lines ordered before
    // this was recorded, or with no discount.
    @Column({ type: 'int', nullable: true })
    discountPercent: number | null

    @Column({ type: 'varchar', length: 16, nullable: true })
    discountSource: string | null

    // The variant (colour + size) this line sells from: its stock is taken at
    // checkout and put back on cancel/return. NULL for lines whose variant
    // went with a deleted product, or that phase 2 could not match when it
    // linked the old lines (docs/PRODUCT_VARIANTS.md).
    // No inverse relation: synchronize only adds this column and its key.
    @ManyToOne(() => ProductVariantEntity, { nullable: true, onDelete: 'SET NULL' })
    variant: ProductVariantEntity | null

    // Colour name when the line was added (ProductName also starts with it).
    // NULL for lines added before phase 2 and for products without a colour.
    @Column({ type: 'varchar', nullable: true })
    colorName: string | null

    @ManyToOne(() => SubSubCategoryEntity, (category) => category.carts)
    category: SubSubCategoryEntity

    @ManyToOne(() => UserEntity, (customer) => customer.carts)
    customer: UserEntity

    @ManyToOne(() => ProductEntity, (product) => product.carts)
    product: ProductEntity

    @ManyToOne(() => CouponEntity, (coupon) => coupon.carts, { nullable: true })
    coupon: CouponEntity

    @ManyToOne(() => BuyingHistoryEntity, (history) => history.carts, { nullable: true })
    history: BuyingHistoryEntity

    @OneToMany(() => ReturnEntity, (ret) => ret.cart)
    returns: ReturnEntity[]
}
