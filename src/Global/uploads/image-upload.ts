/* eslint-disable prettier/prettier */
import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
  PayloadTooLargeException,
  Type,
  UseInterceptors,
  mixin,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as multer from 'multer';
import { dirname, extname, join } from 'path';

// One set of upload rules for every image the API accepts (products, pictures,
// categories, banners, payment screenshots, customize-tee images...).
//
//  - A file is judged by what it really is (its first bytes), never by its
//    name: "IMG_1.PNG", "photo.jfif" or a screenshot without an extension are
//    all fine as long as the bytes are a JPEG / PNG / WebP / GIF.
//  - It is saved under a clean, unique name whose extension matches its real
//    type, so it is served with the right Content-Type.
//  - Anything else is refused with a message a person can act on (HTTP 400 /
//    413), and nothing is left behind on disk.

export const UPLOADS_DIR = './uploads';
export const IMAGE_HELP = 'Use a JPG, PNG, WebP or GIF image.';
const DEFAULT_MAX_BYTES = 30 * 1024 * 1024;

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/pjpeg': '.jpg',
  'image/png': '.png',
  'image/x-png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const EXT_BY_SUFFIX: Record<string, string> = {
  '.jpg': '.jpg',
  '.jpeg': '.jpg',
  '.jpe': '.jpg',
  '.jfif': '.jpg',
  '.pjpeg': '.jpg',
  '.pjp': '.jpg',
  '.png': '.png',
  '.webp': '.webp',
  '.gif': '.gif',
};

export const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

// The extension a file will be saved with, from what the browser says it is
// (type first, then name), or null when it can't be a supported image.
export function guessImageExt(file: { mimetype?: string; originalname?: string }): string | null {
  const mime = String(file.mimetype || '').toLowerCase();
  if (EXT_BY_MIME[mime]) return EXT_BY_MIME[mime];
  return EXT_BY_SUFFIX[extname(file.originalname || '').toLowerCase()] || null;
}

// The real type from the first bytes ('.jpg' | '.png' | '.gif' | '.webp'), or null.
export function detectImageExt(head: Buffer): string | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return '.jpg';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'))) return '.gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  return null;
}

const isHeic = (file: { mimetype?: string; originalname?: string }, head?: Buffer) =>
  /^image\/hei[cf]/i.test(file.mimetype || '') ||
  /\.hei[cf]$/i.test(file.originalname || '') ||
  (!!head && head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp' &&
    /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(head.subarray(8, 12).toString('latin1')));

const unsupportedMessage = (file: { mimetype?: string; originalname?: string }, head?: Buffer) => {
  if (isHeic(file, head)) {
    return 'iPhone HEIC photos are not supported. Export the photo as JPG (or set Camera > Formats to "Most Compatible") and upload it again.';
  }
  const name = file.originalname ? `"${file.originalname}" is not a supported image. ` : 'This file is not a supported image. ';
  return name + IMAGE_HELP;
};

// "My Photo (1).JPG" -> "my-photo-1"; empty -> fallback.
const cleanBaseName = (originalname: string, fallback: string) =>
  (originalname || '')
    .replace(/\.[^.]*$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || fallback;

export interface ImageUploadOptions {
  /** More than 1 accepts several files under the same field. Default 1. */
  maxCount?: number;
  /** Per-file size limit in bytes. Default 30 MB. */
  maxBytes?: number;
  /** Refuse the request when no image was sent. Default false. */
  required?: boolean;
  /** Fixed start of the stored name; default is the cleaned original name. */
  prefix?: string;
}

const formatMb = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB` : `${Math.round(bytes / 1024)} KB`;

function toHttpError(err: any, field: string, maxBytes: number, maxCount: number): Error {
  if (err instanceof HttpException) return err;
  if (err instanceof multer.MulterError) {
    switch (err.code) {
      case 'LIMIT_FILE_SIZE':
        return new PayloadTooLargeException(`The image is too large. The limit is ${formatMb(maxBytes)}.`);
      case 'LIMIT_FILE_COUNT':
        return new BadRequestException(maxCount > 1 ? `You can upload up to ${maxCount} images at once.` : 'Upload one image at a time.');
      case 'LIMIT_UNEXPECTED_FILE':
        if (err.field === field) {
          return new BadRequestException(maxCount > 1 ? `You can upload up to ${maxCount} images at once.` : 'Upload one image at a time.');
        }
        // A developer mistake (form and route disagree on the field name).
        return new BadRequestException(`Unexpected file field "${err.field}". This endpoint expects the image in "${field}".`);
      default:
        return new BadRequestException(`Upload failed: ${err.message}.`);
    }
  }
  if (/multipart|unexpected end of form|boundary/i.test(err?.message || '')) {
    return new BadRequestException('The upload was interrupted. Please try again.');
  }
  return err;
}

async function readHead(path: string): Promise<Buffer> {
  const handle = await fs.open(path, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// Checks a stored upload's real type; renames it when its name says
// otherwise (e.g. a PNG called .jpg), so it is served correctly.
async function verifyStoredImage(file: Express.Multer.File): Promise<void> {
  const head = await readHead(file.path);
  const real = detectImageExt(head);
  if (!real) throw new BadRequestException(unsupportedMessage(file, head));

  const current = extname(file.filename);
  if (current !== real) {
    const filename = file.filename.slice(0, file.filename.length - current.length) + real;
    const path = join(dirname(file.path), filename);
    await fs.rename(file.path, path);
    file.filename = filename;
    file.path = path;
  }
  file.mimetype = MIME_BY_EXT[real];
}

const removeFiles = (files: Express.Multer.File[]) =>
  Promise.all(files.map((file) => fs.unlink(file.path).catch(() => undefined)));

export function createImageUploadInterceptor(field: string, options: ImageUploadOptions = {}): Type<NestInterceptor> {
  const maxCount = Math.max(1, options.maxCount ?? 1);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const upload = multer({
    storage: multer.diskStorage({
      destination: UPLOADS_DIR,
      filename: (_req, file, cb) => {
        const base = options.prefix || cleanBaseName(file.originalname, 'image');
        cb(null, `${base}-${Date.now()}-${randomBytes(4).toString('hex')}${guessImageExt(file)}`);
      },
    }),
    fileFilter: (_req, file, cb) => {
      if (guessImageExt(file)) return cb(null, true);
      cb(new BadRequestException(unsupportedMessage(file)));
    },
    limits: { fileSize: maxBytes, files: maxCount },
  });
  const middleware = maxCount > 1 ? upload.array(field, maxCount) : upload.single(field);

  @Injectable()
  class ImageUploadInterceptor implements NestInterceptor {
    async intercept(context: ExecutionContext, next: CallHandler) {
      const http = context.switchToHttp();
      const req = http.getRequest();
      await new Promise<void>((resolve, reject) =>
        middleware(req, http.getResponse(), (err: any) =>
          err ? reject(toHttpError(err, field, maxBytes, maxCount)) : resolve(),
        ),
      );

      const files: Express.Multer.File[] = req.file ? [req.file] : Array.isArray(req.files) ? req.files : [];
      try {
        if (options.required && files.length === 0) {
          throw new BadRequestException(maxCount > 1 ? 'Please choose at least one image.' : 'Please choose an image.');
        }
        for (const file of files) await verifyStoredImage(file);
      } catch (error) {
        await removeFiles(files);
        throw error;
      }
      return next.handle();
    }
  }
  return mixin(ImageUploadInterceptor);
}

/** Use in place of FileInterceptor / FilesInterceptor for image uploads. */
export const ImageUpload = (field: string, options: ImageUploadOptions = {}) =>
  UseInterceptors(createImageUploadInterceptor(field, options));

// For files served from ./uploads: whatever a file turns out to be, it can
// never run scripts on our domain (an uploaded .html or .svg is inert).
export const UPLOAD_RESPONSE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
