import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  NotFoundException,
  Param,
  ParseIntPipe,
  PipeTransform,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { IsOptional, IsString } from 'class-validator';
import { RequirePermissions } from 'src/Rbac/access.decorators';
import { AuditDetails } from 'src/Rbac/audit.interceptor';
import { P } from 'src/Rbac/permissions';
import { StrictValidation } from 'src/Global/Pipes/strict-validation.pipe';
import { AttributeKind, isAttributeKind } from './attribute-rules';
import { AttributesService } from './attributes.service';

// Body of a create or an edit. The service checks the values
// (attribute-rules.ts); this only refuses unknown fields and non-text.
export class AttributeBodyDto {
  @IsOptional()
  @IsString({ message: 'The name must be text.' })
  name?: string;

  @IsOptional()
  @IsString({ message: 'The colour code must be text.' })
  colorCode?: string;
}

// "colors" | "sizes" | "fabrics", else 404.
const KindPipe: PipeTransform<string, AttributeKind> = {
  transform(value: string) {
    if (!isAttributeKind(value)) throw new NotFoundException('Unknown attribute type.');
    return value;
  },
};

// Admin "Manage attributes" (docs/ATTRIBUTES.md).
@Controller('admin/attributes')
export class AttributesController {
  constructor(private readonly attributes: AttributesService) {}

  @RequirePermissions(P.CATALOG_MANAGE)
  @Get(':kind')
  @Header('Cache-Control', 'no-store')
  list(@Param('kind', KindPipe) kind: AttributeKind) {
    return this.attributes.list(kind);
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Post(':kind')
  async create(
    @Req() req: { audit?: AuditDetails },
    @Param('kind', KindPipe) kind: AttributeKind,
    @Body(StrictValidation) body: AttributeBodyDto,
  ) {
    req.audit = { action: 'catalog.attribute_create', entity: kind, changes: { ...body } };
    const row = await this.attributes.create(kind, body);
    req.audit = { ...req.audit, entityId: row.id, changes: { name: row.name, colorCode: row.colorCode } };
    return row;
  }

  @RequirePermissions(P.CATALOG_MANAGE)
  @Put(':kind/:id')
  async update(
    @Req() req: { audit?: AuditDetails },
    @Param('kind', KindPipe) kind: AttributeKind,
    @Param('id', ParseIntPipe) id: number,
    @Body(StrictValidation) body: AttributeBodyDto,
  ) {
    req.audit = { action: 'catalog.attribute_update', entity: kind, entityId: id, changes: { ...body } };
    const result = await this.attributes.update(kind, id, body);
    req.audit = {
      ...req.audit,
      changes: { before: result.before, after: result.row, legacyLinesRenamed: result.legacyLinesRenamed },
    };
    return result.row;
  }

  @RequirePermissions(P.CATALOG_DELETE)
  @Delete(':kind/:id')
  async remove(
    @Req() req: { audit?: AuditDetails },
    @Param('kind', KindPipe) kind: AttributeKind,
    @Param('id', ParseIntPipe) id: number,
  ) {
    req.audit = { action: 'catalog.attribute_delete', entity: kind, entityId: id };
    const result = await this.attributes.remove(kind, id);
    req.audit = { ...req.audit, changes: { name: result.name } };
    return result;
  }
}
