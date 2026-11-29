import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsInt,
  Max,
  Min,
} from 'class-validator';

// Bulk discount on every product in a set of product types
// (sub_sub_category). product.discountPercentage is an integer column, so
// only whole percentages are valid.

export const MIN_DISCOUNT_PERCENTAGE = 0;
export const MAX_DISCOUNT_PERCENTAGE = 100;
// Far above the real number of product types; it only bounds the SQL.
export const MAX_DISCOUNT_PRODUCT_TYPES = 500;

const ProductTypeIds = () =>
  applyDecorators(
    IsArray({ message: 'categoryIds must be a list of product type ids' }),
    ArrayNotEmpty({ message: 'Select at least one product type' }),
    ArrayMaxSize(MAX_DISCOUNT_PRODUCT_TYPES, {
      message: `Select at most ${MAX_DISCOUNT_PRODUCT_TYPES} product types`,
    }),
    IsInt({ each: true, message: 'Product type ids must be whole numbers' }),
    Min(1, { each: true, message: 'Product type ids must be positive' }),
  );

// "?categoryIds=1,2,3" or "?categoryIds=1&categoryIds=2" -> [1, 2, 3].
// Anything that isn't a plain run of digits becomes NaN, which IsInt then
// rejects, so "1.5", "abc" and "0x10" are refused rather than coerced.
export const toIdList = (value: unknown): unknown => {
  if (value === undefined || value === null) return value;
  const parts = Array.isArray(value) ? value : String(value).split(',');
  return parts
    .map((part) => String(part).trim())
    .filter((part) => part !== '')
    .map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
};

// Which product types: shared by the update and its preview.
export class DiscountScopeDto {
  @ProductTypeIds()
  categoryIds: number[];
}

// PUT /admin/update-discount
export class UpdateDiscountDto extends DiscountScopeDto {
  @IsInt({ message: 'Discount must be a whole number' })
  @Min(MIN_DISCOUNT_PERCENTAGE, {
    message: `Discount must be between ${MIN_DISCOUNT_PERCENTAGE} and ${MAX_DISCOUNT_PERCENTAGE}`,
  })
  @Max(MAX_DISCOUNT_PERCENTAGE, {
    message: `Discount must be between ${MIN_DISCOUNT_PERCENTAGE} and ${MAX_DISCOUNT_PERCENTAGE}`,
  })
  discountPercentage: number;
}

// GET /admin/update-discount/preview?categoryIds=1,2,3
export class DiscountPreviewQueryDto {
  @Transform(({ value }) => toIdList(value))
  @ProductTypeIds()
  categoryIds: number[];
}
