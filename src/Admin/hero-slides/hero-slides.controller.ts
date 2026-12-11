/* eslint-disable prettier/prettier */
import {
  BadRequestException,
  Body,
  CallHandler,
  Controller,
  Delete,
  ExecutionContext,
  Get,
  Header,
  Injectable,
  NestInterceptor,
  Param,
  ParseIntPipe,
  Patch,
  PayloadTooLargeException,
  Post,
  Put,
  Req,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import * as multer from 'multer';
import { guessImageExt } from 'src/Global/uploads/image-upload';
import { Public, RequirePermissions } from 'src/Rbac/access.decorators';
import { P } from 'src/Rbac/permissions';
import { IMAGE_MAX_BYTES } from './hero-slide-rules';
import { HeroSlidesService, SlideUploads, UPLOADS_DIR } from './hero-slides.service';

// Multipart upload for create / edit: desktopImage (photo for computers) and
// mobileImage (optional photo for phones), one file each. Accepted and named
// by the same rule as every other image upload (guessImageExt); the real type
// is checked again from the first bytes in HeroSlidesService, which also
// deletes both files on ANY failure.
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (_req, file, cb) =>
      cb(null, `hero-${Date.now()}-${randomBytes(6).toString('hex')}${guessImageExt(file)}`),
  }),
  fileFilter: (_req, file, cb) => {
    if (guessImageExt(file)) return cb(null, true);
    const message = 'Use a JPG, PNG, WebP or GIF image.';
    cb(new BadRequestException({ statusCode: 400, message, fields: { [file.fieldname]: message } }));
  },
  limits: { fileSize: IMAGE_MAX_BYTES, files: 2, fields: 20, fieldSize: 8 * 1024 },
}).fields([
  { name: 'desktopImage', maxCount: 1 },
  { name: 'mobileImage', maxCount: 1 },
]);

@Injectable()
class SlideUploadInterceptor implements NestInterceptor {
  async intercept(context: ExecutionContext, next: CallHandler) {
    const http = context.switchToHttp();
    const req = http.getRequest();
    await new Promise<void>((resolve, reject) =>
      upload(req, http.getResponse(), (err: any) => {
        if (!err) return resolve();
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            return reject(new PayloadTooLargeException(`A photo is too large. The limit is ${IMAGE_MAX_BYTES / (1024 * 1024)} MB.`));
          }
          if (err.code === 'LIMIT_UNEXPECTED_FILE') {
            return reject(new BadRequestException('Send one desktopImage and at most one mobileImage.'));
          }
          return reject(new BadRequestException(`Upload failed: ${err.message}.`));
        }
        reject(err);
      }),
    );
    return next.handle();
  }
}

const filesOf = (files: Record<string, Express.Multer.File[]> | undefined): SlideUploads => ({
  desktopImage: files?.desktopImage?.[0],
  mobileImage: files?.mobileImage?.[0],
});

// The home page's photo slider. Rules: hero-slide-rules.ts. All writes are
// audited (AuditInterceptor) with a named action and before/after.
@Controller('admin')
export class HeroSlidesController {
  constructor(private readonly slides: HeroSlidesService) {}

  // The slides that are on, in order. Read by the cached (ISR) home page.
  @Public()
  @Get('hero-slides/live')
  @Header('Cache-Control', 'no-store')
  live() {
    return this.slides.live();
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Get('hero-slides')
  @Header('Cache-Control', 'no-store')
  list() {
    return this.slides.listForAdmin();
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Post('hero-slides')
  @UseInterceptors(SlideUploadInterceptor)
  async create(@Req() req, @Body() body: unknown, @UploadedFiles() files?: Record<string, Express.Multer.File[]>) {
    const { data, audit } = await this.slides.create(body, filesOf(files));
    req.audit = audit;
    return data;
  }

  // Declared before 'hero-slides/:id' so "order" is never read as an id.
  @RequirePermissions(P.CONTENT_MANAGE)
  @Put('hero-slides/order')
  async reorder(@Req() req, @Body() body: unknown) {
    const { data, audit } = await this.slides.reorder(body);
    req.audit = audit;
    return data;
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Put('hero-slides/:id')
  @UseInterceptors(SlideUploadInterceptor)
  async update(
    @Req() req,
    // Parsed in the service: pipes run after the upload is already on disk,
    // and the service deletes it on ANY failure.
    @Param('id') id: string,
    @Body() body: unknown,
    @UploadedFiles() files?: Record<string, Express.Multer.File[]>,
  ) {
    const { data, audit } = await this.slides.update(id, body, filesOf(files));
    req.audit = audit;
    return data;
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Patch('hero-slides/:id/enabled')
  async setEnabled(@Req() req, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { data, audit } = await this.slides.setEnabled(id, body);
    req.audit = audit;
    return data;
  }

  @RequirePermissions(P.CONTENT_MANAGE)
  @Delete('hero-slides/:id')
  async remove(@Req() req, @Param('id', ParseIntPipe) id: number) {
    const { data, audit } = await this.slides.remove(id);
    req.audit = audit;
    return data;
  }
}
