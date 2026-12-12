/* Admin reports: GET only, read-only (ReportsService). Each route needs the
 * same permissions as the admin page that shows it (frontend
 * utils/adminAccess.js PAGE_RULES), checked by the global AccessPolicyGuard:
 *
 *   sales, products       reports:view + finance:view
 *   inventory             reports:view + inventory:view
 *   customers, operations reports:view + customers:view
 *
 * Within a report: finance:view shows money (customers), customers:contact
 * shows full phone numbers, reports:export allows bigger pages (the Excel
 * export reads the whole list page by page).
 *
 * Query: from, to (YYYY-MM-DD, Bangladesh days, both inclusive), groupBy,
 * page, pageSize, plus per-report options. Bad input is a 400.
 */
import { Controller, Get, Header, Query, Req } from '@nestjs/common';
import { RequirePermissions } from 'src/Rbac/access.decorators';
import { P } from 'src/Rbac/permissions';
import { RbacService } from 'src/Rbac/rbac.service';
import {
  parseIntParam,
  parsePaging,
  parseRange,
  pickOne,
} from './report-range';
import {
  CUSTOMER_SORTS,
  DIRS,
  INVENTORY_LISTS,
  INVENTORY_SORTS,
  PRODUCT_SORTS,
  ReportsService,
  Viewer,
} from './reports.service';

@Controller('admin/reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly rbac: RbacService,
  ) {}

  private viewer(req: any): Viewer {
    return {
      finance: this.rbac.hasAllPermissions(req.staff, [P.FINANCE_VIEW]),
      contact: this.rbac.hasAllPermissions(req.staff, [P.CUSTOMERS_CONTACT]),
    };
  }

  private canExport(req: any): boolean {
    return this.rbac.hasAllPermissions(req.staff, [P.REPORTS_EXPORT]);
  }

  @RequirePermissions(P.REPORTS_VIEW, P.FINANCE_VIEW)
  @Get('sales')
  @Header('Cache-Control', 'no-store')
  sales(@Query() query: Record<string, unknown>) {
    return this.reports.sales(parseRange(query));
  }

  @RequirePermissions(P.REPORTS_VIEW, P.FINANCE_VIEW)
  @Get('products')
  @Header('Cache-Control', 'no-store')
  products(@Req() req, @Query() query: Record<string, unknown>) {
    const range = parseRange(query);
    return this.reports.products(range, {
      paging: parsePaging(query, this.canExport(req)),
      sort: pickOne(query.sort, 'sort', PRODUCT_SORTS, 'units'),
      dir: pickOne(query.dir, 'dir', DIRS, 'desc'),
      q: query.q,
      productId:
        query.productId === undefined || query.productId === ''
          ? null
          : parseIntParam(query.productId, 'productId', { def: 0, min: 1, max: 2147483647 }),
    });
  }

  @RequirePermissions(P.REPORTS_VIEW, P.INVENTORY_VIEW)
  @Get('inventory')
  @Header('Cache-Control', 'no-store')
  inventory(@Req() req, @Query() query: Record<string, unknown>) {
    const range = parseRange(query);
    return this.reports.inventory(range, {
      paging: parsePaging(query, this.canExport(req)),
      lowStock: parseIntParam(query.lowStock, 'lowStock', { def: 5, min: 0, max: 100000 }),
      deadDays: parseIntParam(query.deadDays, 'deadDays', { def: 30, min: 1, max: 730 }),
      list: pickOne(query.list, 'list', INVENTORY_LISTS, 'all'),
      sort: pickOne(query.sort, 'sort', INVENTORY_SORTS, 'stock'),
      dir: pickOne(query.dir, 'dir', DIRS, 'asc'),
      q: query.q,
    });
  }

  @RequirePermissions(P.REPORTS_VIEW, P.CUSTOMERS_VIEW)
  @Get('customers')
  @Header('Cache-Control', 'no-store')
  customers(@Req() req, @Query() query: Record<string, unknown>) {
    const range = parseRange(query);
    return this.reports.customers(range, this.viewer(req), {
      paging: parsePaging(query, this.canExport(req)),
      sort: pickOne(query.sort, 'sort', CUSTOMER_SORTS, 'spend'),
      dir: pickOne(query.dir, 'dir', DIRS, 'desc'),
    });
  }

  @RequirePermissions(P.REPORTS_VIEW, P.CUSTOMERS_VIEW)
  @Get('operations')
  @Header('Cache-Control', 'no-store')
  operations(@Req() req, @Query() query: Record<string, unknown>) {
    const range = parseRange(query);
    return this.reports.operations(range, this.viewer(req), {
      paging: parsePaging(query, this.canExport(req)),
      stuckDays: parseIntParam(query.stuckDays, 'stuckDays', { def: 3, min: 1, max: 365 }),
    });
  }
}
