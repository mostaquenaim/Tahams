import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { ProductEntity } from 'src/Global/Entities/product.entity';
import { SubSubCategoryEntity } from 'src/Global/Entities/subSubCategory.entity';
import { refreshProductSummaries } from 'src/Variants/product-summary';
import { updateReturning } from 'src/Variants/sql';
import {
  DiscountInputError,
  discountStatus,
  parseDiscountInput,
} from 'src/Pricing/discounts';
import {
  DiscountScopeDto,
  UpdateDiscountDto,
} from '../DTOs/update-discount.dto';

export interface BulkDiscountResult {
  message: string;
  updatedCount: number; // product types changed
  productCount: number; // products whose type discount changed
}

export interface BulkDiscountPreview {
  productTypeCount: number;
  productCount: number;
  // products in these types with a discount of their own: they get the
  // higher of the two (docs/DISCOUNTS.md)
  productsWithOwnDiscount: number;
}

// Product type discounts (docs/DISCOUNTS.md). A type's discount lives on the
// type itself; every product listed in it gets the highest live one of its
// own discount and its types'. Setting a type discount never writes the
// products' own discounts (it used to overwrite them all).
@Injectable()
export class ProductDiscountService {
  constructor(
    @InjectRepository(ProductEntity)
    private readonly products: Repository<ProductEntity>,
    @InjectRepository(SubSubCategoryEntity)
    private readonly productTypes: Repository<SubSubCategoryEntity>,
  ) {}

  // Every product type with its discount, for the admin page.
  async list() {
    const rows = await this.productTypes.manager.query(
      `SELECT t.id, t.name, t."isDisabled", sc.name AS "categoryName",
              c.name AS "seriesName", t."discountPercentage",
              t."discountStartsAt", t."discountEndsAt",
              (SELECT count(DISTINCT psc."productId")::int
                 FROM product_size_category psc
                 JOIN product p ON p.id = psc."productId" AND p."mergedIntoId" IS NULL
                WHERE psc."categoryId" = t.id) AS "productCount"
         FROM "sub-sub-category" t
         LEFT JOIN "sub-category" sc ON sc.id = t."categoryId"
         LEFT JOIN category c ON c.id = sc."categoryId"
        ORDER BY c.name NULLS LAST, sc.name NULLS LAST, t.name, t.id`,
    );
    const now = Date.now();
    return rows.map((r) => ({
      ...r,
      status: discountStatus(
        {
          percent: r.discountPercentage,
          startsAt: r.discountStartsAt,
          endsAt: r.discountEndsAt,
        },
        now,
      ),
    }));
  }

  // What setting a discount on these types would touch.
  async preview({ categoryIds }: DiscountScopeDto): Promise<BulkDiscountPreview> {
    const ids = await this.existingProductTypeIds(categoryIds);
    const [row] = await this.products.manager.query(
      `SELECT count(*)::int AS "productCount",
              count(*) FILTER (WHERE p."discountPercentage" > 0)::int AS "productsWithOwnDiscount"
         FROM product p
        WHERE p."mergedIntoId" IS NULL
          AND EXISTS (SELECT 1 FROM product_size_category psc
                       WHERE psc."productId" = p.id AND psc."categoryId" = ANY($1::int[]))`,
      [ids],
    );
    return {
      productTypeCount: ids.length,
      productCount: Number(row?.productCount) || 0,
      productsWithOwnDiscount: Number(row?.productsWithOwnDiscount) || 0,
    };
  }

  // Set the discount (and its window) of these types, and update the copy
  // on their products, in ONE transaction: a page never sees the type
  // changed but its products not.
  async apply(dto: UpdateDiscountDto): Promise<BulkDiscountResult> {
    let discount: ReturnType<typeof parseDiscountInput>;
    try {
      discount = parseDiscountInput(
        {
          percent: dto.discountPercentage,
          startsAt: dto.startsAt,
          endsAt: dto.endsAt,
        },
        Date.now(),
      );
    } catch (e) {
      if (e instanceof DiscountInputError) throw new BadRequestException(e.message);
      throw e;
    }
    const ids = await this.existingProductTypeIds(dto.categoryIds);
    return this.products.manager.transaction(async (m) => {
      await m.query(
        `UPDATE "sub-sub-category"
            SET "discountPercentage" = $2, "discountStartsAt" = $3, "discountEndsAt" = $4
          WHERE id = ANY($1::int[])`,
        [ids, discount.percent, discount.startsAt, discount.endsAt],
      );
      const productIds = await this.productIdsIn(m, ids);
      const changed = await refreshProductSummaries(m, productIds);
      const what =
        discount.percent === 0
          ? 'Discount removed from'
          : `Discount set to ${discount.percent}% on`;
      return {
        message: `${what} ${ids.length} product type${ids.length === 1 ? '' : 's'} (${productIds.length} product${productIds.length === 1 ? '' : 's'}).`,
        updatedCount: ids.length,
        productCount: changed.length,
      };
    });
  }

  // Products in these types that have a discount of their own (to clear
  // them, so only the type discount counts).
  async ownDiscounts({ categoryIds }: DiscountScopeDto) {
    const ids = await this.existingProductTypeIds(categoryIds);
    const rows = await this.products.manager.query(
      `SELECT p.id, p.name, p."productId" AS slug, p."discountPercentage",
              p."discountStartsAt", p."discountEndsAt"
         FROM product p
        WHERE p."mergedIntoId" IS NULL AND p."discountPercentage" > 0
          AND EXISTS (SELECT 1 FROM product_size_category psc
                       WHERE psc."productId" = p.id AND psc."categoryId" = ANY($1::int[]))
        ORDER BY p.name, p.id`,
      [ids],
    );
    const now = Date.now();
    return rows.map((r) => ({
      ...r,
      status: discountStatus(
        {
          percent: r.discountPercentage,
          startsAt: r.discountStartsAt,
          endsAt: r.discountEndsAt,
        },
        now,
      ),
    }));
  }

  // Set the own discount of exactly these products (from the preview) to
  // none. Only products still in the chosen types with a discount: a stale
  // list can't clear anything else.
  async clearOwnDiscounts(
    { categoryIds }: DiscountScopeDto,
    productIds: number[],
  ) {
    const ids = await this.existingProductTypeIds(categoryIds);
    const wanted = [...new Set((productIds || []).map(Number))].filter(
      (n) => Number.isInteger(n) && n > 0,
    );
    if (wanted.length === 0) {
      throw new BadRequestException('Choose at least one product.');
    }
    const changed = await updateReturning(
      this.products.manager,
      `UPDATE product p
          SET "discountPercentage" = 0, "discountStartsAt" = NULL, "discountEndsAt" = NULL
        WHERE p.id = ANY($2::int[]) AND p."discountPercentage" > 0
          AND EXISTS (SELECT 1 FROM product_size_category psc
                       WHERE psc."productId" = p.id AND psc."categoryId" = ANY($1::int[]))
        RETURNING p.id`,
      [ids, wanted],
    );
    const n = changed.length;
    return {
      message: `Cleared the own discount of ${n} product${n === 1 ? '' : 's'}.`,
      clearedIds: changed.map((r) => Number(r.id)),
      clearedCount: n,
    };
  }

  private async productIdsIn(m: EntityManager, typeIds: number[]) {
    const rows = await m.query(
      `SELECT DISTINCT "productId" AS id FROM product_size_category
        WHERE "categoryId" = ANY($1::int[]) AND "productId" IS NOT NULL
        ORDER BY 1`,
      [typeIds],
    );
    return rows.map((r) => Number(r.id));
  }

  // De-duplicated ids, all of which exist; otherwise a 404 naming the missing
  // ones (a stale admin tab must not silently apply to fewer types).
  private async existingProductTypeIds(
    categoryIds: number[],
  ): Promise<number[]> {
    const ids = [...new Set(categoryIds)];
    const found = await this.productTypes.find({
      select: { id: true },
      where: { id: In(ids) },
    });
    const foundIds = new Set(found.map((type) => type.id));
    const missing = ids.filter((id) => !foundIds.has(id));
    if (missing.length) {
      throw new NotFoundException(
        `Product type${missing.length === 1 ? '' : 's'} not found: ${missing.join(', ')}`,
      );
    }
    return ids;
  }
}
