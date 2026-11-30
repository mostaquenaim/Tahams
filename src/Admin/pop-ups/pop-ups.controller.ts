/* eslint-disable prettier/prettier */
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomBytes } from 'crypto';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { Public, RequirePermissions } from 'src/Rbac/access.decorators';
import { P } from 'src/Rbac/permissions';
import { IMAGE_MAX_BYTES, IMAGE_TYPES } from './pop-up-rules';
import { PopUpsService, UPLOADS_DIR } from './pop-ups.service';

const ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

// Multipart image upload for create / edit. The real file type is checked
// again from its first bytes in PopUpsService (a browser can lie).
const imageUpload = () =>
  FileInterceptor('image', {
    storage: diskStorage({
      destination: UPLOADS_DIR,
      filename: (_req, file, cb) =>
        cb(null, `popup-${Date.now()}-${randomBytes(6).toString('hex')}${IMAGE_TYPES[file.mimetype]}`),
    }),
    fileFilter: (_req, file, cb) => {
      const ext = extname(file.originalname || '').toLowerCase();
      if (IMAGE_TYPES[file.mimetype] && ALLOWED_EXTENSIONS.includes(ext)) return cb(null, true);
      cb(new BadRequestException({ statusCode: 400, message: 'Use a JPG, PNG, WebP or GIF image.', fields: { image: 'Use a JPG, PNG, WebP or GIF image.' } }), false);
    },
    limits: { fileSize: IMAGE_MAX_BYTES, files: 1, fields: 10, fieldSize: 4 * 1024 },
  });

// Storefront pop-ups. Rules: pop-up-rules.ts. All writes are audited
// (AuditInterceptor) with a named action and before/after.
@Controller('admin')
export class PopUpsController {
  constructor(private readonly popUps: PopUpsService) {}

  // The pop-up to show right now (or popUp: null). Never cached, so a
  // pop-up appears and disappears exactly on time.
  @Public()
  @Get('pop-ups/live')
  @Header('Cache-Control', 'no-store')
  live() {
    return this.popUps.live();
  }

  // Kept so a storefront built before this change keeps working during the
  // deploy: same shape it always read (the pop-up object, or null), with
  // correct ISO times. New code uses GET /admin/pop-ups/live.
  @Public()
  @Get('view-active-pop-up')
  @Header('Cache-Control', 'no-store')
  async legacyLive() {
    const { popUp } = await this.popUps.live();
    if (!popUp) return null;
    return { ...popUp, isActive: true, startDate: popUp.startsAt, endDate: popUp.endsAt };
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Get('pop-ups')
  @Header('Cache-Control', 'no-store')
  list() {
    return this.popUps.listForAdmin();
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Post('pop-ups')
  @UseInterceptors(imageUpload())
  async create(@Req() req, @Body() body: unknown, @UploadedFile() image?: Express.Multer.File) {
    const { data, audit } = await this.popUps.create(body, image);
    req.audit = audit;
    return data;
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Put('pop-ups/:id')
  @UseInterceptors(imageUpload())
  async update(
    @Req() req,
    // Parsed in the service: pipes run after the upload is already on disk,
    // and the service deletes it on ANY failure.
    @Param('id') id: string,
    @Body() body: unknown,
    @UploadedFile() image?: Express.Multer.File,
  ) {
    const { data, audit } = await this.popUps.update(id, body, image);
    req.audit = audit;
    return data;
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Patch('pop-ups/:id/enabled')
  async setEnabled(@Req() req, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { data, audit } = await this.popUps.setEnabled(id, body);
    req.audit = audit;
    return data;
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Delete('pop-ups/:id')
  async remove(@Req() req, @Param('id', ParseIntPipe) id: number) {
    const { data, audit } = await this.popUps.remove(id);
    req.audit = audit;
    return data;
  }
}
