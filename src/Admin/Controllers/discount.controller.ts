import { Body, Controller, Get, Put, Query, Req } from '@nestjs/common';
import { RequirePermissions } from 'src/Rbac/access.decorators';
import { AuditDetails } from 'src/Rbac/audit.interceptor';
import { P } from 'src/Rbac/permissions';
import { StrictValidation } from 'src/Global/Pipes/strict-validation.pipe';
import {
  DiscountPreviewQueryDto,
  UpdateDiscountDto,
} from '../DTOs/update-discount.dto';
import { ProductDiscountService } from '../Services/product-discount.service';

// Bulk discounts by product type. HTTP only: validation lives in the DTOs,
// the work in ProductDiscountService, and the audit row is written by the
// global AuditInterceptor from req.audit.
@Controller('admin')
export class DiscountController {
  constructor(private readonly discounts: ProductDiscountService) {}

  // How many products an update would change, for the confirmation step.
  @RequirePermissions(P.PRICING_DISCOUNT)
  @Get('update-discount/preview')
  preview(@Query(StrictValidation) query: DiscountPreviewQueryDto) {
    return this.discounts.preview(query);
  }

  @RequirePermissions(P.PRICING_DISCOUNT)
  @Put('update-discount')
  async updateDiscount(
    @Req() req: { audit?: AuditDetails },
    @Body(StrictValidation) dto: UpdateDiscountDto,
  ) {
    const changes = {
      categoryIds: dto.categoryIds,
      discountPercentage: dto.discountPercentage,
    };
    // Set before the work so a failed attempt is logged under the same name.
    req.audit = {
      action: 'pricing.bulk_discount',
      entity: 'sub_sub_category',
      changes,
    };
    const result = await this.discounts.apply(dto);
    req.audit = {
      ...req.audit,
      changes: { ...changes, updatedCount: result.updatedCount },
    };
    return result;
  }
}
