/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

// Filter for GET /admin/view-all-products. The query string used to be passed
// straight into TypeORM's andWhere(), so ?filter=<text> ran as raw SQL (anyone
// could read any table). Only these exact filters exist now; the value is
// always bound as a parameter, never pasted into SQL.
//
//   (none)                       -> every product
//   ?filter[publishable]=true    -> published products   (admin "All products")
//   ?filter[publishable]=false   -> unpublished products (admin "Publish product")
export interface ProductListFilter {
  publishable?: boolean;
}

const BOOLEAN: Record<string, boolean> = { true: true, false: false };

export function parseProductListFilter(raw: unknown): ProductListFilter {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Invalid filter. Use filter[publishable]=true or filter[publishable]=false.');
  }

  const filter: ProductListFilter = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'publishable') {
      throw new BadRequestException(`Unknown filter "${key}". Only filter[publishable] is supported.`);
    }
    const parsed = typeof value === 'boolean' ? value : BOOLEAN[String(value)];
    if (parsed === undefined) {
      throw new BadRequestException('filter[publishable] must be true or false.');
    }
    filter.publishable = parsed;
  }
  return filter;
}
