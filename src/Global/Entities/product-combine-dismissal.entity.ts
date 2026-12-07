/* eslint-disable prettier/prettier */
import { Entity, Column, PrimaryGeneratedColumn, CreateDateColumn } from 'typeorm';

// A "Combine products" suggestion the admin said is NOT one design
// (docs/COMBINE_PRODUCTS.md). Keyed by the group's sorted product ids, so the
// suggestion comes back if another product joins the group.
@Entity('product_combine_dismissal')
export class ProductCombineDismissalEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', unique: true })
  groupKey: string;

  @CreateDateColumn({ type: 'timestamp' })
  createdAt: Date;
}
