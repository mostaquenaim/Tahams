/* eslint-disable prettier/prettier */
import {
    Column,
    CreateDateColumn,
    Entity,
    PrimaryGeneratedColumn,
    UpdateDateColumn,
    VersionColumn,
} from 'typeorm';

// One slide of the big photo slider at the top of the home page.
// Rules: src/Admin/hero-slides/hero-slide-rules.ts. Shown when enabled, in
// `position` order (at most MAX_LIVE_SLIDES are on at once).
export type HeroButton = { text: string; url: string };

@Entity('hero_slide')
export class HeroSlideEntity {
    @PrimaryGeneratedColumn()
    id: number;

    // A file name inside ./uploads (served by GET /admin/getimage/:name), or,
    // only for the slide the first-boot migration made, a path of an image
    // the storefront itself ships ("/cover-photos/...").
    @Column({ type: 'varchar', length: 255 })
    desktopImage: string;

    // Optional photo for phones (portrait); null = phones show desktopImage.
    @Column({ type: 'varchar', length: 255, nullable: true })
    mobileImage: string | null;

    // Describes the photo for screen readers and search engines.
    @Column({ type: 'varchar', length: 160 })
    alt: string;

    // Small line above the heading ("New season").
    @Column({ type: 'varchar', length: 40, nullable: true })
    eyebrow: string | null;

    @Column({ type: 'varchar', length: 80, nullable: true })
    heading: string | null;

    @Column({ type: 'varchar', length: 180, nullable: true })
    subheading: string | null;

    // 0-2 buttons. The first is drawn solid, the second outlined.
    @Column({ type: 'jsonb', default: () => `'[]'` })
    buttons: HeroButton[];

    // Makes the whole slide one link. Only when there are no buttons.
    @Column({ type: 'varchar', length: 500, nullable: true })
    slideUrl: string | null;

    // 'left' | 'center' | 'right'
    @Column({ type: 'varchar', length: 10, default: 'left' })
    textPosition: string;

    // 'light' (white text) | 'dark' (black text)
    @Column({ type: 'varchar', length: 10, default: 'light' })
    textColour: string;

    @Column({ default: true })
    enabled: boolean;

    // Order on the slider, 1 = first. Changed only by the reorder route.
    @Column({ type: 'int', default: 0 })
    position: number;

    // Bumped on every edit. Edits must send the version they started from,
    // so one admin can't silently overwrite another's change.
    @VersionColumn({ default: 1 })
    version: number;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
}
