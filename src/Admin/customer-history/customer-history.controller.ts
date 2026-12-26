import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { P } from 'src/Rbac/permissions';
import { RequirePermissions } from 'src/Rbac/access.decorators';
import { parseOrderIds } from './pathao-history';
import { PathaoHistoryService } from './pathao-history.service';

@Controller('admin')
export class CustomerHistoryController {
  constructor(private readonly pathaoHistory: PathaoHistoryService) {}

  // A phone number's delivery record with Pathao. POST keeps customers'
  // numbers out of URLs and access logs.
  @RequirePermissions(P.ORDERS_VIEW)
  @Post('customer-delivery-history')
  @HttpCode(200)
  lookup(@Body('phone') phone: unknown) {
    return this.pathaoHistory.lookup(phone);
  }

  // Ratings already looked up, for the Orders list: ?orders=12,15
  @RequirePermissions(P.ORDERS_VIEW)
  @Get('customer-delivery-history/saved')
  saved(@Query('orders') orders: string) {
    return this.pathaoHistory.savedForOrders(parseOrderIds(orders));
  }
}
