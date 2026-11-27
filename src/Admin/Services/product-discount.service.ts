import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, SelectQueryBuilder } from 'typeorm';
import { ProductEntity } from 'src/Global/Entities/product.entity';
import { SubSubCategoryEntity } from 'src/Global/Entities/subSubCategory.entity';
import {
  DiscountScopeDto,
  UpdateDiscountDto,
} from '../DTOs/update-discount.dto';

export interface BulkDiscountResult {
  message: string;
  updatedCount: number;
}

export interface BulkDiscountPreview {
  productTypeCount: number;
  productCount: number;
}

// Alias for the product table inside the scoping sub-queries.
const PRODUCT = 'scoped_product';

// Bulk discounts: set one discountPercentage on every product that has stock
// rows (product_size_category) in the given product types. Input is already
// validated by UpdateDiscountDto / DiscountPreviewQueryDto.
@Injectable()
export class ProductDiscountService {
  constructor(
    @InjectRepository(ProductEntity)
    private readonly products: Repository<ProductEntity>,
    @InjectRepository(SubSubCategoryEntity)
    private readonly productTypes: Repository<SubSubCategoryEntity>,
  ) {}

  // How many products an update with this scope would change.
  async preview({
    categoryIds,
  }: DiscountScopeDto): Promise<BulkDiscountPreview> {
    const ids = await this.existingProductTypeIds(categoryIds);
    const productCount = await this.inProductTypes(
      this.products.createQueryBuilder(PRODUCT),
    )
      .setParameter('categoryIds', ids)
      .getCount(); // COUNT(DISTINCT id): a product in several sizes counts once
    return { productTypeCount: ids.length, productCount };
  }

  // One UPDATE ... WHERE id IN (sub-query): a single atomic statement, so a
  // product added to a type concurrently is either fully in or fully out,
  // and the statement doesn't grow with the number of products.
  async apply({
    categoryIds,
    discountPercentage,
  }: UpdateDiscountDto): Promise<BulkDiscountResult> {
    const ids = await this.existingProductTypeIds(categoryIds);
    // getQuery() keeps :...categoryIds as a placeholder; the outer UPDATE
    // binds it.
    const scopedIds = this.inProductTypes(
      this.products.manager
        .createQueryBuilder()
        .subQuery()
        .select(`${PRODUCT}.id`)
        .from(ProductEntity, PRODUCT),
    ).getQuery();
    const result = await this.products
      .createQueryBuilder()
      .update(ProductEntity)
      .set({ discountPercentage })
      .where(`id IN ${scopedIds}`)
      .setParameter('categoryIds', ids)
      .execute();

    const updatedCount = result.affected ?? 0;
    return {
      message:
        updatedCount > 0
          ? `Discount set to ${discountPercentage}% on ${updatedCount} product${updatedCount === 1 ? '' : 's'}.`
          : 'The selected product types have no products; nothing changed.',
      updatedCount,
    };
  }

  // Products with at least one stock row in :categoryIds. Joins through the
  // entity relations, so no foreign-key column name is spelled out here.
  private inProductTypes<T>(qb: SelectQueryBuilder<T>): SelectQueryBuilder<T> {
    return qb
      .innerJoin(`${PRODUCT}.pscs`, `${PRODUCT}_psc`)
      .innerJoin(`${PRODUCT}_psc.category`, `${PRODUCT}_type`)
      .where(`${PRODUCT}_type.id IN (:...categoryIds)`);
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
