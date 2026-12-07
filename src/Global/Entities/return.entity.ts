/* eslint-disable prettier/prettier */
import { Entity, Column, PrimaryGeneratedColumn, ManyToMany, OneToMany, ManyToOne } from 'typeorm';
import { CartsEntity } from './cart.entity';

@Entity('returnORcancel')
export class ReturnEntity {

    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    quantity: number;

    @Column({ default: false })
    isApproved: boolean

    @Column({ nullable: true })
    reason: string

    // Set when approved: units taken off the order line, and how much the
    // line total went down. NULL on requests approved before these were
    // recorded. amountRemoved is also NULL when the line couldn't be repriced
    // (an older line already changed by the old approval code).
    @Column({ type: 'int', nullable: true })
    unitsRemoved: number | null

    @Column({ type: 'int', nullable: true })
    amountRemoved: number | null

    // Set when an admin rejects the request: nothing on the order or in stock
    // changes, the request just stops being pending. A request is pending
    // while it is neither approved nor rejected.
    @Column({ type: 'timestamptz', nullable: true })
    rejectedAt: Date | null

    // Why it was rejected (optional, staff-written).
    @Column({ type: 'varchar', length: 500, nullable: true })
    rejectNote: string | null

    @ManyToOne(() => CartsEntity, (cart) => cart.returns)
    cart: CartsEntity
}
