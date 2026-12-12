import { Body, Controller, Get, Header, Post, Put, Query, Req } from '@nestjs/common';
import { Public, RequirePermissions } from 'src/Rbac/access.decorators';
import { AuditDetails } from 'src/Rbac/audit.interceptor';
import { P } from 'src/Rbac/permissions';
import { StrictValidation } from 'src/Global/Pipes/strict-validation.pipe';
import {
  ClearProductDiscountsDto,
  DiscountPreviewQueryDto,
  UpdateDiscountDto,
} from '../DTOs/update-discount.dto';
import { ProductDiscountService } from '../Services/product-discount.service';

// Product type discounts (docs/DISCOUNTS.md). HTTP only: validation lives in
// the DTOs, the work in ProductDiscountService, and the audit row is written
// by the global AuditInterceptor from req.audit.
@Controller('admin')
export class DiscountController {
  constructor(private readonly discounts: ProductDiscountService) {}

  // The server's clock, so the storefront switches a price at the exact
  // moment a discount starts or ends even when the shopper's computer clock
  // is wrong (checkout decides by this clock).
  @Public()
  @Get('server-time')
  @Header('Cache-Control', 'no-store')
  serverTime() {
    return { serverNow: new Date().toISOString() };
  }

  // Every product type with its discount and window, for the admin page.
  @RequirePermissions(P.PRICING_DISCOUNT)
  @Get('discounts/product-types')
  @Header('Cache-Control', 'no-store')
  productTypes() {
    return this.discounts.list();
  }

  // How many products a type discount would reach, for the confirmation step.
  @RequirePermissions(P.PRICING_DISCOUNT)
  @Get('update-discount/preview')
  preview(@Query(StrictValidation) query: DiscountPreviewQueryDto) {
    return this.discounts.preview(query);
  }

  // Set (or remove, with 0) the discount of these product types, with an
  // optional window. Never writes the products' own discounts.
  @RequirePermissions(P.PRICING_DISCOUNT)
  @Put('update-discount')
  async updateDiscount(
    @Req() req: { audit?: AuditDetails },
    @Body(StrictValidation) dto: UpdateDiscountDto,
  ) {
    const changes = {
      categoryIds: dto.categoryIds,
      discountPercentage: dto.discountPercentage,
      startsAt: dto.startsAt ?? null,
      endsAt: dto.endsAt ?? null,
    };
    // Set before the work so a failed attempt is logged under the same name.
    req.audit = {
      // the name existing audit rows use (it always meant "discount by type")
      action: 'pricing.bulk_discount',
      entity: 'sub_sub_category',
      changes,
    };
    const result = await this.discounts.apply(dto);
    req.audit = {
      ...req.audit,
      changes: { ...changes, updatedCount: result.updatedCount, productCount: result.productCount },
    };
    return result;
  }

  // Products in these types with a discount of their own (the preview of the
  // clear tool).
  @RequirePermissions(P.PRICING_DISCOUNT)
  @Get('discounts/own')
  @Header('Cache-Control', 'no-store')
  ownDiscounts(@Query(StrictValidation) query: DiscountPreviewQueryDto) {
    return this.discounts.ownDiscounts(query);
  }

  // Clear the own discount of exactly these products (so the type discount
  // is what counts).
  @RequirePermissions(P.PRICING_DISCOUNT)
  @Post('discounts/own/clear')
  async clearOwn(
    @Req() req: { audit?: AuditDetails },
    @Body(StrictValidation) dto: ClearProductDiscountsDto,
  ) {
    req.audit = {
      action: 'pricing.clear_own_discounts',
      entity: 'product',
      changes: { categoryIds: dto.categoryIds, productIds: dto.productIds },
    };
    const result = await this.discounts.clearOwnDiscounts(dto, dto.productIds);
    req.audit = {
      ...req.audit,
      changes: { ...req.audit.changes, clearedIds: result.clearedIds },
    };
    return result;
  }
}
