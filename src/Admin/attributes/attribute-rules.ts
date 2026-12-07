/* Product attributes: colours, sizes and fabrics (admin "Manage attributes").
 *
 * Pure rules, no database: the service (attributes.service.ts) uses them and
 * attribute-rules.spec.ts tests them. See docs/ATTRIBUTES.md.
 *
 *   - A name is trimmed and inner runs of spaces become one space.
 *   - Two attributes of the same kind may not share a name, whatever the
 *     capitals ("Navy blue" = "NAVY BLUE"). Two colours may not share a colour
 *     code either: the old product edit form finds the colour by its code.
 *   - Anything a product still uses can't be deleted.
 */

export type AttributeKind = 'colors' | 'sizes' | 'fabrics';

export const ATTRIBUTE_KINDS: AttributeKind[] = ['colors', 'sizes', 'fabrics'];

export const MAX_NAME_LENGTH = 50;

export interface KindInfo {
  table: string; // quoted SQL table name
  one: string; // "colour"
  many: string; // "colours"
}

export const KINDS: Record<AttributeKind, KindInfo> = {
  colors: { table: 'colors', one: 'colour', many: 'colours' },
  sizes: { table: 'size', one: 'size', many: 'sizes' },
  fabrics: { table: 'fabric', one: 'fabric', many: 'fabrics' },
};

export class AttributeInputError extends Error {}

export const isAttributeKind = (v: unknown): v is AttributeKind =>
  typeof v === 'string' && (ATTRIBUTE_KINDS as string[]).includes(v);

/** "  Navy   Blue " -> "Navy Blue". */
export const cleanName = (v: unknown): string =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';

/** The form names are compared in: "Navy Blue" -> "navy blue". */
export const nameKey = (v: unknown): string => cleanName(v).toLowerCase();

/** A checked name, or AttributeInputError. */
export function parseName(v: unknown, kind: AttributeKind): string {
  if (v !== undefined && v !== null && typeof v !== 'string') {
    throw new AttributeInputError(`The ${KINDS[kind].one} name must be text.`);
  }
  const name = cleanName(v);
  if (!name) throw new AttributeInputError(`Enter a ${KINDS[kind].one} name.`);
  if (name.length > MAX_NAME_LENGTH) {
    throw new AttributeInputError(
      `The ${KINDS[kind].one} name can be at most ${MAX_NAME_LENGTH} characters.`,
    );
  }
  return name;
}

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * "#1a2b3c", "1A2B3C" or "#abc" -> "#1A2B3C" / "#AABBCC". `stored`: the
 * colour's current code, accepted unchanged even if it isn't one of these
 * (codes saved before this check).
 */
export function parseColorCode(v: unknown, stored?: string | null): string {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new AttributeInputError('Pick the colour (a colour code like #1A2B3C).');
  }
  const text = v.trim();
  if (stored != null && text === stored) return stored;
  const m = HEX.exec(text);
  if (!m) {
    throw new AttributeInputError(
      'The colour code must look like #1A2B3C (# and six digits 0-9 or letters A-F).',
    );
  }
  const hex = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
  return `#${hex.toUpperCase()}`;
}

/** Same colour code, whatever the capitals or a missing "#". */
export const colorCodeKey = (v: unknown): string =>
  typeof v === 'string' ? v.trim().replace(/^#/, '').toLowerCase() : '';

export interface Usage {
  products: number; // products (incl. hidden and combined ones) that use it
  examples: string[]; // a few of their names
}

/** Why it can't be deleted, or null when nothing uses it. */
export function deleteBlocker(
  kind: AttributeKind,
  name: string,
  usage: Usage,
): string | null {
  if (usage.products <= 0) return null;
  const n = usage.products;
  const shown = usage.examples.slice(0, 3).join(', ');
  const more = n > usage.examples.slice(0, 3).length ? ', ...' : '';
  return (
    `Can't delete the ${KINDS[kind].one} "${name}": ${n} product${n === 1 ? '' : 's'} ` +
    `still use${n === 1 ? 's' : ''} it (${shown}${more}). ` +
    `Change ${n === 1 ? 'that product' : 'those products'} first.`
  );
}
