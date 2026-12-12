import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

// Product type discounts (sub_sub_category, docs/DISCOUNTS.md). Discounts
// are integer columns, so only whole percentages are valid.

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

// PUT /admin/update-discount: the discount of these product types (not of
// their products, docs/DISCOUNTS.md). startsAt / endsAt: optional, ISO with
// an offset ("2026-12-12T10:00:00+06:00"); checked by parseDiscountInput.
export class UpdateDiscountDto extends DiscountScopeDto {
  @IsInt({ message: 'Discount must be a whole number' })
  @Min(MIN_DISCOUNT_PERCENTAGE, {
    message: `Discount must be between ${MIN_DISCOUNT_PERCENTAGE} and ${MAX_DISCOUNT_PERCENTAGE}`,
  })
  @Max(MAX_DISCOUNT_PERCENTAGE, {
    message: `Discount must be between ${MIN_DISCOUNT_PERCENTAGE} and ${MAX_DISCOUNT_PERCENTAGE}`,
  })
  discountPercentage: number;

  @IsOptional()
  @IsString({ message: 'The start must be a date and time' })
  startsAt?: string | null;

  @IsOptional()
  @IsString({ message: 'The end must be a date and time' })
  endsAt?: string | null;
}

// POST /admin/discounts/clear-product-discounts: clear the own discount of
// these products (from the preview list) in these types.
export class ClearProductDiscountsDto extends DiscountScopeDto {
  @IsArray({ message: 'productIds must be a list of product ids' })
  @ArrayNotEmpty({ message: 'Choose at least one product' })
  @ArrayMaxSize(5000, { message: 'Too many products at once' })
  @IsInt({ each: true, message: 'Product ids must be whole numbers' })
  @Min(1, { each: true, message: 'Product ids must be positive' })
  productIds: number[];
}

// GET /admin/update-discount/preview?categoryIds=1,2,3
export class DiscountPreviewQueryDto {
  @Transform(({ value }) => toIdList(value))
  @ProductTypeIds()
  categoryIds: number[];
}
