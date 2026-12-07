/* The new admin product form (phase 4, docs/PRODUCT_VARIANTS.md): every
 * colour and size of a product in one form, like the sakigai admin.
 *
 *   types       where the product is listed: each product type with the
 *               sizes it offers (Adults S-3XL, Bigboss 4XL+, ...);
 *   colours     each with its own sizes and stock (and, separately
 *               uploaded, its own photos);
 *   sizePrices  one price per size, the same for every colour (empty =
 *               the product's selling price).
 *
 * Pure: parsing and every rule that needs no database, so all of it is
 * unit tested in product-form.spec.ts. The service checks the ids against
 * the database.
 */

export interface FormType {
  categoryId: number;
  // null = offered without a size
  sizeIds: (number | null)[];
}

export interface FormColourSize {
  sizeId: number | null;
  stock: number;
  // the stock the form showed when it was opened (edit only): the change
  // is applied relative to it, so an order placed meanwhile isn't undone
  stockBefore?: number;
}

export interface FormColour {
  // product_color id when editing an existing colour
  id?: number;
  // the colour (colors.id); null = "no colour", only as the only colour
  colorId: number | null;
  sizes: FormColourSize[];
}

export interface VariantForm {
  types: FormType[];
  colours: FormColour[];
  // sizeId (or null) -> price; null price = the product's selling price
  sizePrices: Map<number | null, number | null>;
}

export class FormError extends Error {}

const isInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v);
const asId = (v: unknown, what: string): number => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!isInt(n) || (n as number) <= 0) throw new FormError(`${what} is not valid.`);
  return n as number;
};
const asSizeId = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : asId(v, 'A size');
const asCount = (v: unknown, what: string): number => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!isInt(n) || (n as number) < 0) {
    throw new FormError(`${what} must be a whole number, 0 or more.`);
  }
  return n as number;
};

/**
 * Parse and check the form's `variants` field (JSON string or object).
 * Throws FormError with a message for the admin.
 */
export function parseVariantForm(raw: unknown): VariantForm {
  let data: any = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      throw new FormError('The colours and sizes could not be read. Reload the page.');
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new FormError('The colours and sizes are missing. Reload the page.');
  }

  // ---- types ----
  if (!Array.isArray(data.types)) throw new FormError('Product types are missing.');
  const types: FormType[] = [];
  const seenTypes = new Set<number>();
  for (const t of data.types) {
    const categoryId = asId(t?.categoryId, 'A product type');
    if (seenTypes.has(categoryId)) {
      throw new FormError('A product type is listed twice.');
    }
    seenTypes.add(categoryId);
    const rawSizes = Array.isArray(t?.sizeIds) ? t.sizeIds : [];
    const sizeIds: (number | null)[] = [];
    for (const s of rawSizes.length ? rawSizes : [null]) {
      const id = asSizeId(s);
      if (sizeIds.includes(id)) throw new FormError('A product type lists a size twice.');
      sizeIds.push(id);
    }
    types.push({ categoryId, sizeIds });
  }

  // ---- colours ----
  if (!Array.isArray(data.colours) || data.colours.length === 0) {
    throw new FormError('Add at least one colour.');
  }
  const colours: FormColour[] = [];
  const seenColours = new Set<number | null>();
  const seenRowIds = new Set<number>();
  for (const c of data.colours) {
    const colorId =
      c?.colorId === null || c?.colorId === undefined || c?.colorId === ''
        ? null
        : asId(c.colorId, 'A colour');
    if (seenColours.has(colorId)) throw new FormError('A colour is listed twice.');
    seenColours.add(colorId);
    let id: number | undefined;
    if (c?.id !== undefined && c?.id !== null && c?.id !== '') {
      id = asId(c.id, 'A colour');
      if (seenRowIds.has(id)) throw new FormError('A colour is listed twice.');
      seenRowIds.add(id);
    }
    if (!Array.isArray(c?.sizes) || c.sizes.length === 0) {
      throw new FormError('Every colour needs at least one size.');
    }
    const sizes: FormColourSize[] = [];
    for (const s of c.sizes) {
      const sizeId = asSizeId(s?.sizeId);
      if (sizes.some((x) => x.sizeId === sizeId)) {
        throw new FormError('A colour has the same size twice.');
      }
      const entry: FormColourSize = { sizeId, stock: asCount(s?.stock ?? 0, 'Stock') };
      if (s?.stockBefore !== undefined && s?.stockBefore !== null && s?.stockBefore !== '') {
        entry.stockBefore = asCount(s.stockBefore, 'Stock');
      }
      sizes.push(entry);
    }
    colours.push({ ...(id !== undefined ? { id } : {}), colorId, sizes });
  }
  if (colours.length > 1 && seenColours.has(null)) {
    throw new FormError('Pick a colour for every colour row (or keep only one row without a colour).');
  }

  // ---- prices ----
  const sizePrices = new Map<number | null, number | null>();
  const rawPrices = Array.isArray(data.sizePrices) ? data.sizePrices : [];
  for (const p of rawPrices) {
    const sizeId = asSizeId(p?.sizeId);
    if (sizePrices.has(sizeId)) throw new FormError('A size has two prices.');
    const price =
      p?.price === null || p?.price === undefined || p?.price === ''
        ? null
        : asCount(p.price, 'A price');
    if (price === 0) throw new FormError('A size price must be at least 1 (or empty for the normal price).');
    sizePrices.set(sizeId, price);
  }

  // ---- consistency ----
  const colourSizes = new Set(colours.flatMap((c) => c.sizes.map((s) => s.sizeId)));
  const listed = new Set(types.flatMap((t) => t.sizeIds));
  // A type listed WITHOUT a size, for a product whose colours have sizes,
  // only places the product in that category (as the old rows did); it
  // sells nothing there.
  const sized = [...colourSizes].some((s) => s !== null);
  if (types.length) {
    for (const s of listed) {
      if (s === null && sized) continue;
      if (!colourSizes.has(s)) throw new FormError(sizeMessage('listed', s));
    }
    for (const s of colourSizes) {
      if (!listed.has(s)) throw new FormError(sizeMessage('unlisted', s));
    }
  }
  for (const s of sizePrices.keys()) {
    if (!colourSizes.has(s)) {
      throw new FormError('A price is set for a size no colour has.');
    }
  }
  return { types, colours, sizePrices };
}

// The service swaps the placeholder for the size's name.
export const SIZE_PLACEHOLDER = '{size}';
function sizeMessage(kind: 'listed' | 'unlisted', s: number | null) {
  const name = s === null ? 'without a size' : `${SIZE_PLACEHOLDER}#${s}`;
  return kind === 'listed'
    ? `A product type offers size ${name}, but no colour has it. Add it to a colour or untick it.`
    : `A colour has size ${name}, but no product type offers it. Tick it in a product type.`;
}

/** Every size id the form uses (to check they exist and name them). */
export const sizeIdsOf = (f: VariantForm): number[] => [
  ...new Set(
    [
      ...f.types.flatMap((t) => t.sizeIds),
      ...f.colours.flatMap((c) => c.sizes.map((s) => s.sizeId)),
    ].filter((s): s is number => s !== null),
  ),
];
