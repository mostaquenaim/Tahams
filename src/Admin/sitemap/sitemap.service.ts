import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

// Data for the storefront's sitemap.xml (frontend pages/sitemap.xml.js).
// Only what search engines should find, and only the addresses: one light
// query, no joins loaded into memory (the server is small, docs/SITEMAP.md).
@Injectable()
export class SitemapService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  /**
   * Slugs of the products that have a public page: published, with a slug,
   * not combined into another product, and listed in at least one product
   * type (the product page answers 404 without one). Oldest first, so the
   * order is stable.
   */
  async productSlugs(): Promise<string[]> {
    const rows: { slug: string }[] = await this.ds.query(
      `SELECT p."productId" AS slug
         FROM product p
        WHERE p.publishable = true
          AND p."mergedIntoId" IS NULL
          AND p."productId" IS NOT NULL
          AND btrim(p."productId") <> ''
          AND EXISTS (SELECT 1 FROM product_size_category psc WHERE psc."productId" = p.id)
        ORDER BY p.id`,
    );
    return rows.map((r) => r.slug);
  }
}
