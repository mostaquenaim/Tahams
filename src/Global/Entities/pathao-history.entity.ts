import { Column, Entity, PrimaryColumn } from 'typeorm';

// Pathao's last answer for a phone number, so the Orders list can show
// ratings without asking Pathao on every page load. Written each time staff
// look a number up (src/Admin/customer-history); nothing else uses it.
@Entity('pathao-history')
export class PathaoHistoryEntity {
  @PrimaryColumn({ type: 'varchar', length: 11 })
  phone: string;

  @Column({ type: 'boolean' })
  found: boolean;

  // null when Pathao gives only a rating
  @Column({ type: 'int', nullable: true })
  total: number | null;

  @Column({ type: 'int', nullable: true })
  delivered: number | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  rating: string | null;

  @Column({ type: 'timestamptz' })
  checkedAt: Date;
}
