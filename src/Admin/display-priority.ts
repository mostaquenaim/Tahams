import { BadRequestException } from '@nestjs/common';

export const MAX_DISPLAY_PRIORITY = 999999;

/**
 * A product form's display priority: a whole number, 0 when left empty.
 * Higher = earlier on the storefront's category and product type pages
 * (the sorting itself: frontend utils/catalog.js byDisplayOrder).
 */
export function parseDisplayPriority(value: unknown): number {
  const text = value === null || value === undefined ? '' : String(value).trim();
  if (text === '') return 0;
  const n = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(n <= MAX_DISPLAY_PRIORITY)) {
    throw new BadRequestException(
      `Display priority must be a whole number from 0 to ${MAX_DISPLAY_PRIORITY}.`,
    );
  }
  return n;
}
