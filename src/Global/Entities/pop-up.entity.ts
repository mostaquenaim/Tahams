/* eslint-disable prettier/prettier */
import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Exclusion,
    PrimaryGeneratedColumn,
    UpdateDateColumn,
    VersionColumn,
} from 'typeorm';

// A storefront pop-up. It is LIVE when enabled AND startsAt <= now < endsAt
// (see src/Admin/pop-ups/pop-up-rules.ts). Times are timestamptz: exact
// instants, independent of the server's or the browser's time zone.
//
// The database itself guarantees the rules, so no code path (two admins
// saving at once, a script, a manual SQL edit) can break them:
//   - an enabled pop-up always has a real window (end after start)
//   - two enabled pop-ups never overlap, so at most one is ever live
@Entity('pop_up')
@Check(
    'CHK_pop_up_enabled_window',
    `NOT "enabled" OR ("startsAt" IS NOT NULL AND "endsAt" IS NOT NULL AND "endsAt" > "startsAt")`,
)
@Exclusion(
    'EXCL_pop_up_no_overlap',
    `USING gist (tstzrange("startsAt", "endsAt", '[)') WITH &&) WHERE ("enabled")`,
)
export class PopUpEntity {
    @PrimaryGeneratedColumn()
    id: number;

    // Image file name inside ./uploads (served by GET /admin/getimage/:name).
    @Column()
    filename: string;

    // Admin-facing name. Unique (case-insensitive check in PopUpsService).
    @Column({ unique: true })
    title: string;

    // Where a click goes: a site path ("/categories/eid") or an http(s) URL.
    @Column({ type: 'varchar', nullable: true })
    url: string | null;

    @Column({ default: false })
    enabled: boolean;

    @Column({ type: 'timestamptz', nullable: true })
    startsAt: Date | null;

    @Column({ type: 'timestamptz', nullable: true })
    endsAt: Date | null;

    // Bumped on every save. Edits must send the version they started from,
    // so one admin can't silently overwrite another's change. The storefront
    // also uses it so an edited pop-up shows again to people who closed it.
    @VersionColumn({ default: 1 })
    version: number;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;

    // ---- Legacy, read only by PopUpsService.migrateLegacyData() --------
    // Before Nov 2026 pop-ups stored naive times (+6h shifted) and an
    // isActive flag plus a separate active_pop_up table. These stay mapped
    // (but never selected) so synchronize doesn't drop them before the
    // one-time migration has copied them. Never write them.
    @Column({ default: true, select: false })
    isActive: boolean;

    @Column({ type: 'timestamp', nullable: true, select: false })
    startDate: Date | null;

    @Column({ type: 'timestamp', nullable: true, select: false })
    endDate: Date | null;
}
