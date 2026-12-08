/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Header, Post, Query, Req } from '@nestjs/common';
import { RequirePermissions } from 'src/Rbac/access.decorators';
import { P } from 'src/Rbac/permissions';
import { CombineProductsService } from './combine-products.service';

// "Combine products" (docs/COMBINE_PRODUCTS.md). Combining hides products and
// moves their stock and orders, so it needs edit + delete + inventory rights;
// looking needs edit. Writes are audited with a named action.
@Controller('admin/combine-products')
export class CombineProductsController {
  constructor(private readonly combine: CombineProductsService) {}

  @RequirePermissions(P.PRODUCTS_EDIT)
  @Get('suggestions')
  @Header('Cache-Control', 'no-store')
  // ?sameColour=1: only products with exactly the same colours together
  suggestions(@Query('sameColour') sameColour?: string) {
    return this.combine.suggestions({ sameColour: sameColour === '1' || sameColour === 'true' });
  }

  @RequirePermissions(P.PRODUCTS_EDIT)
  @Get('search')
  @Header('Cache-Control', 'no-store')
  search(@Query('q') q: string) {
    return this.combine.search(q);
  }

  @RequirePermissions(P.PRODUCTS_EDIT)
  @Get('history')
  @Header('Cache-Control', 'no-store')
  history() {
    return this.combine.history();
  }

  // Changes nothing (read-only transaction, always rolled back).
  @RequirePermissions(P.PRODUCTS_EDIT)
  @Post('preview')
  @Header('Cache-Control', 'no-store')
  preview(@Body() body: unknown) {
    return this.combine.preview(body);
  }

  // { mainId, otherIds, fingerprint (from the preview), acceptPriceChanges }
  @RequirePermissions(P.PRODUCTS_EDIT, P.PRODUCTS_DELETE, P.INVENTORY_UPDATE)
  @Post()
  async run(@Req() req, @Body() body: unknown) {
    const { data, audit } = await this.combine.combine(body);
    req.audit = audit;
    return data;
  }

  // "Not the same design": hide this suggestion.
  @RequirePermissions(P.PRODUCTS_EDIT)
  @Post('dismiss')
  async dismiss(@Req() req, @Body('productIds') productIds: unknown) {
    const { data, audit } = await this.combine.dismiss(productIds);
    req.audit = audit;
    return data;
  }
}
