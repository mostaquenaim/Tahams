import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { Allow } from 'class-validator';
import { Public, RequirePermissions } from 'src/Rbac/access.decorators';
import { AuditDetails } from 'src/Rbac/audit.interceptor';
import { P } from 'src/Rbac/permissions';
import { StrictValidation } from 'src/Global/Pipes/strict-validation.pipe';
import { MenuService } from './menu.service';

// Request bodies: only these fields are accepted (anything else is a 400);
// the service checks their values (menu-rules.ts) and words the errors.
export class NameBodyDto {
  @Allow() name?: unknown;
}
export class GroupBodyDto {
  @Allow() name?: unknown;
  @Allow() hideInMenu?: unknown;
}
export class SeriesBodyDto {
  @Allow() name?: unknown;
  @Allow() filename?: unknown;
  @Allow() navGroupId?: unknown;
  @Allow() hideInMenu?: unknown;
}
export class OrderBodyDto {
  @Allow() top?: unknown;
  @Allow() groups?: unknown;
}
export class LabelOrderBodyDto {
  @Allow() ids?: unknown;
}
export class TypeLabelBodyDto {
  @Allow() labelId?: unknown;
}
export class MoveCategoryBodyDto {
  @Allow() seriesId?: unknown;
}
export class MoveTypeBodyDto {
  @Allow() categoryId?: unknown;
}

type AuditReq = { audit?: AuditDetails };

// The site menu (docs/MENU.md).
@Controller('admin/menu')
export class MenuController {
  constructor(private readonly menu: MenuService) {}

  // The storefront menu, whole, in one call.
  @Public()
  @Get()
  publicMenu() {
    return this.menu.publicMenu();
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Get('manage')
  @Header('Cache-Control', 'no-store')
  manage() {
    return this.menu.manage();
  }

  /* Groups */

  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('groups')
  async createGroup(@Req() req: AuditReq, @Body(StrictValidation) body: GroupBodyDto) {
    req.audit = { action: 'menu.group_create', entity: 'nav_group', changes: { ...body } };
    const row = await this.menu.createGroup(body);
    req.audit = { ...req.audit, entityId: row.id, changes: { name: row.name, slug: row.slug } };
    return row;
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('groups/:id')
  async updateGroup(
    @Req() req: AuditReq,
    @Param('id', ParseIntPipe) id: number,
    @Body(StrictValidation) body: GroupBodyDto,
  ) {
    req.audit = { action: 'menu.group_update', entity: 'nav_group', entityId: id, changes: { ...body } };
    const result = await this.menu.updateGroup(id, body);
    req.audit = { ...req.audit, changes: result };
    return result.after;
  }

  @RequirePermissions(P.CATALOG_DELETE)
  @Delete('groups/:id')
  async deleteGroup(@Req() req: AuditReq, @Param('id', ParseIntPipe) id: number) {
    req.audit = { action: 'menu.group_delete', entity: 'nav_group', entityId: id };
    const result = await this.menu.deleteGroup(id);
    req.audit = { ...req.audit, changes: { name: result.name } };
    return result;
  }

  /* Series */

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('series/:id')
  async updateSeries(
    @Req() req: AuditReq,
    @Param('id', ParseIntPipe) id: number,
    @Body(StrictValidation) body: SeriesBodyDto,
  ) {
    req.audit = { action: 'menu.series_update', entity: 'category', entityId: id, changes: { ...body } };
    const result = await this.menu.updateSeries(id, body);
    req.audit = { ...req.audit, changes: result };
    return { id, ...result.after };
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('order')
  async saveOrder(@Req() req: AuditReq, @Body(StrictValidation) body: OrderBodyDto) {
    req.audit = { action: 'menu.order_save', entity: 'nav_group', changes: { ...body } };
    return this.menu.saveOrder({ ...body });
  }

  /* Labels */

  @RequirePermissions(P.CATALOG_MANAGE)
  @Post('categories/:id/labels')
  async createLabel(
    @Req() req: AuditReq,
    @Param('id', ParseIntPipe) categoryId: number,
    @Body(StrictValidation) body: NameBodyDto,
  ) {
    req.audit = { action: 'menu.label_create', entity: 'nav_label', changes: { categoryId, ...body } };
    const row = await this.menu.createLabel(categoryId, body);
    req.audit = { ...req.audit, entityId: row.id };
    return row;
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('categories/:id/label-order')
  async reorderLabels(
    @Req() req: AuditReq,
    @Param('id', ParseIntPipe) categoryId: number,
    @Body(StrictValidation) body: LabelOrderBodyDto,
  ) {
    const ids = body?.ids;
    req.audit = { action: 'menu.label_order', entity: 'sub-category', entityId: categoryId, changes: { ids } };
    if (!Array.isArray(ids) || !ids.every((v) => Number.isInteger(v) && v > 0)) {
      throw new BadRequestException('ids must be a list of label ids.');
    }
    return this.menu.reorderLabels(categoryId, ids);
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('labels/:id')
  async renameLabel(
    @Req() req: AuditReq,
    @Param('id', ParseIntPipe) id: number,
    @Body(StrictValidation) body: NameBodyDto,
  ) {
    req.audit = { action: 'menu.label_rename', entity: 'nav_label', entityId: id, changes: { ...body } };
    const result = await this.menu.renameLabel(id, body);
    req.audit = { ...req.audit, changes: result };
    return result.after;
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('labels/:id/default')
  async setDefaultLabel(@Req() req: AuditReq, @Param('id', ParseIntPipe) id: number) {
    req.audit = { action: 'menu.label_default', entity: 'nav_label', entityId: id };
    return this.menu.setDefaultLabel(id);
  }

  @RequirePermissions(P.CATALOG_DELETE)
  @Delete('labels/:id')
  async deleteLabel(@Req() req: AuditReq, @Param('id', ParseIntPipe) id: number) {
    req.audit = { action: 'menu.label_delete', entity: 'nav_label', entityId: id };
    const result = await this.menu.deleteLabel(id);
    req.audit = { ...req.audit, changes: result };
    return result;
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('types/:id/label')
  async setTypeLabel(
    @Req() req: AuditReq,
    @Param('id', ParseIntPipe) id: number,
    @Body(StrictValidation) body: TypeLabelBodyDto,
  ) {
    req.audit = { action: 'menu.type_label', entity: 'sub-sub-category', entityId: id, changes: { ...body } };
    const result = await this.menu.setTypeLabel(id, body?.labelId);
    req.audit = { ...req.audit, changes: result };
    return { id, labelId: result.after.navLabelId };
  }

  /* Moves */

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('categories/:id/series')
  async moveCategory(
    @Req() req: AuditReq,
    @Param('id', ParseIntPipe) id: number,
    @Body(StrictValidation) body: MoveCategoryBodyDto,
  ) {
    req.audit = { action: 'menu.category_move', entity: 'sub-category', entityId: id, changes: { ...body } };
    const result = await this.menu.moveCategory(id, body?.seriesId);
    req.audit = { ...req.audit, changes: result };
    return result;
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put('types/:id/category')
  async moveType(
    @Req() req: AuditReq,
    @Param('id', ParseIntPipe) id: number,
    @Body(StrictValidation) body: MoveTypeBodyDto,
  ) {
    req.audit = { action: 'menu.type_move', entity: 'sub-sub-category', entityId: id, changes: { ...body } };
    const result = await this.menu.moveType(id, body?.categoryId);
    req.audit = { ...req.audit, changes: result };
    return result;
  }
}
