/* Combining products: the pure rules (no database), docs/COMBINE_PRODUCTS.md.
 *
 * Old designs were uploaded as separate products, one per colour or one per
 * Men/Women line. Combining folds the OTHER products into the MAIN one:
 *
 *   - a colour the main product doesn't have moves over with its sizes,
 *     stock and photos;
 *   - a colour it already has is the same garment (the user's rule,
 *     2026-12-07: same-named Men/Women products are one product), so each
 *     size keeps the HIGHEST of the numbers (user, 2026-12-08; it used to be
 *     the lowest), and sizes whose numbers differed are listed for a
 *     recount. Never added;
 *   - every size ends with ONE price for all colours: the main product's,
 *     or for a size only another product had, that product's price;
 *   - listings (product types) move over, duplicates dropped, and every
 *     type lists EVERY size (user, 2026-12-08: Adult S-3XL + Big Boss
 *     4XL-10XL = both types sell S-10XL);
 *   - the other products' own photos go with their colour when it is new to
 *     the main product, else they become the main product's own photos;
 *     photos the admin unticked (`dropPhotos`, by file) are left out. The
 *     main product's featured image always stays (it is the card image).
 *
 * planCombine only DECIDES; CombineProductsService loads the rows (locked)
 * and applies the plan in one transaction.
 */
import { createHash } from 'crypto';

export interface CProduct {
  id: number;
  name: string;
  sellingPrice: number;
  discountPercentage: number;
  vatPercentage: number;
  colorId: number | null;
  filename: string | null;
  thumbImage: string | null;
  mergedIntoId: number | null;
  // listed in the Couples series (two sizes per line): never combined
  couples: boolean;
}

export interface CColour {
  id: number;
  productId: number;
  colorId: number | null;
  colorName: string | null;
  retired: boolean;
  sortOrder: number;
}

export interface CVariant {
  id: number;
  productId: number;
  productColorId: number;
  sizeId: number | null;
  sizeName: string | null;
  stock: number;
  retired: boolean;
  priceOverride: number | null;
}

export interface CListing {
  id: number;
  productId: number;
  categoryId: number | null;
  sizeId: number | null;
  // for the admin only (not in the fingerprint)
  categoryName?: string | null;
  sizeName?: string | null;
}

export interface CPicture {
  id: number;
  productId: number;
  productColorId: number | null;
  filename: string;
  sortOrder: number;
  thumb?: string | null;
  // the row the featured-image endpoint returns (getProductFtImage)
  isThumbnail?: boolean;
}

export interface CombineOptions {
  // files of photos the admin unticked
  dropPhotos?: string[];
}

// One photo the combined product could show, for the admin's picker.
export interface PhotoChoice {
  filename: string;
  thumb: string | null;
  productId: number;
  colour: string | null; // the colour it shows on, null = all colours
  featured: boolean; // a product's featured (card) image
  locked: boolean; // the main product's card image: always kept
}

export interface CombineInput {
  mainId: number;
  otherIds: number[];
  products: CProduct[];
  colours: CColour[];
  variants: CVariant[];
  listings: CListing[];
  pictures: CPicture[];
}

export interface StockCopy {
  productId: number;
  stock: number;
}

export interface DifferingStock {
  colour: string;
  size: string;
  copies: StockCopy[];
  result: number;
}

export interface PriceChange {
  productId: number;
  size: string;
  sizeId: number | null;
  from: number;
  to: number;
}

export interface ProductFieldChange {
  productId: number;
  field: 'discountPercentage' | 'vatPercentage';
  from: number;
  to: number;
}

export interface CombinePlan {
  // non-empty: nothing may be done
  blockers: string[];

  // product_color rows that move to the main product, with their new order
  colourMoves: { rowId: number; sortOrder: number }[];
  // main product colour rows to un-retire (another product still sells it)
  colourRevives: number[];
  // other products' colour rows whose variants all went to the main product:
  // they stay on their product, retired
  emptiedColourRows: number[];
  // other products left with no colour row at all get a retired one
  // (every product has one; docs/PRODUCT_VARIANTS.md)
  placeholderColours: { productId: number; colorId: number | null }[];

  // variants that move to the main product (under this colour row)
  variantMoves: { variantId: number; productColorId: number }[];
  // variants folded into one of the main product's: order lines move to
  // `into`, then `from` is deleted
  variantMerges: { fromId: number; intoId: number }[];
  // the main product's variants whose stock / retired flag change
  variantUpdates: { variantId: number; stock: number; retired: boolean }[];
  // the size's price for every colour after combining (null = sellingPrice)
  sizePrices: { sizeId: number | null; priceOverride: number | null }[];

  listingMoves: number[];
  listingDeletes: number[];
  // (type, size) pairs to add so every type lists every size
  listingInserts: { categoryId: number; sizeId: number }[];

  pictureMoves: { id: number; productColorId: number | null; sortOrder: number }[];
  // picture rows whose file the main product already shows (row only;
  // the file itself is never deleted)
  pictureDeletes: number[];
  // the other products' featured images, as picture rows of the main product
  pictureInserts: {
    fromProductId: number;
    filename: string;
    thumb: string | null;
    productColorId: number | null;
    sortOrder: number;
  }[];

  // for the admin
  photos: PhotoChoice[]; // every photo, in the order it would show
  addedSizes: { type: string; sizes: string[] }[];
  newColours: { colour: string; fromProductId: number }[];
  sharedColours: { colour: string; productIds: number[] }[];
  differing: DifferingStock[];
  priceChanges: PriceChange[];
  productChanges: ProductFieldChange[];
  // true when anything a customer pays changes: the admin must agree
  needsPriceConsent: boolean;
}

const colourKey = (colorId: number | null) => (colorId === null ? 'none' : `c${colorId}`);
const sizeKey = (sizeId: number | null) => (sizeId === null ? 'none' : `s${sizeId}`);
const byOrder = (a: CColour, b: CColour) => a.sortOrder - b.sortOrder || a.id - b.id;

interface WorkingVariant {
  id: number;
  stock: number;
  retired: boolean;
  owner: number; // product it came from (for the recount list)
  sizeId: number | null;
  sizeName: string | null;
  changed: boolean;
}

interface WorkingRow {
  id: number;
  colorId: number | null;
  colorName: string | null;
  retired: boolean;
  sizes: Map<string, WorkingVariant>;
}

export function planCombine(input: CombineInput, options: CombineOptions = {}): CombinePlan {
  const plan: CombinePlan = {
    blockers: [],
    colourMoves: [],
    colourRevives: [],
    emptiedColourRows: [],
    placeholderColours: [],
    variantMoves: [],
    variantMerges: [],
    variantUpdates: [],
    sizePrices: [],
    listingMoves: [],
    listingDeletes: [],
    listingInserts: [],
    pictureMoves: [],
    pictureDeletes: [],
    pictureInserts: [],
    photos: [],
    addedSizes: [],
    newColours: [],
    sharedColours: [],
    differing: [],
    priceChanges: [],
    productChanges: [],
    needsPriceConsent: false,
  };
  const block = (msg: string) => {
    if (!plan.blockers.includes(msg)) plan.blockers.push(msg);
  };

  const productById = new Map(input.products.map((p) => [p.id, p]));
  const main = productById.get(input.mainId);
  const ids = [input.mainId, ...input.otherIds];
  const label = (id: number) => {
    const p = productById.get(id);
    return p ? `"${p.name}" (#${id})` : `#${id}`;
  };

  // ---- the request itself --------------------------------------------
  if (!main) block(`Product #${input.mainId} was not found.`);
  if (input.otherIds.length === 0) block('Choose at least one product to combine into the main one.');
  if (new Set(ids).size !== ids.length) block('A product is chosen twice.');
  for (const id of input.otherIds) {
    if (!productById.has(id)) block(`Product #${id} was not found.`);
  }
  for (const id of ids) {
    const p = productById.get(id);
    if (!p) continue;
    if (p.mergedIntoId !== null) {
      block(`${label(id)} was already combined into #${p.mergedIntoId}.`);
    }
    if (p.couples) {
      block(`${label(id)} is a Couples product (two sizes per order line); those can't be combined.`);
    }
  }
  if (plan.blockers.length) return plan;

  const coloursOf = (pid: number) =>
    input.colours.filter((c) => c.productId === pid).sort(byOrder);
  const variantsOfRow = (rowId: number) =>
    input.variants
      .filter((v) => v.productColorId === rowId)
      .sort((a, b) => a.id - b.id);
  const liveVariantsOf = (pid: number) =>
    input.variants.filter((v) => v.productId === pid && !v.retired);

  // ---- things that can't be combined -----------------------------------
  // "No colour" only as the only colour (same rule as the product form).
  const liveColourKeys = new Map<string, number[]>();
  for (const id of ids) {
    for (const c of coloursOf(id)) {
      if (c.retired) continue;
      const k = colourKey(c.colorId);
      liveColourKeys.set(k, [...(liveColourKeys.get(k) || []), id]);
    }
  }
  if (liveColourKeys.has('none') && liveColourKeys.size > 1) {
    const without = [...new Set(liveColourKeys.get('none'))].map(label).join(', ');
    block(`${without} has no colour. Set its colour in the product form first, then combine.`);
  }
  // Sold without sizes next to sized: a product is one or the other.
  const sized = ids.filter((id) => liveVariantsOf(id).some((v) => v.sizeId !== null));
  const sizeless = ids.filter((id) => liveVariantsOf(id).some((v) => v.sizeId === null));
  if (sized.length && sizeless.length) {
    block(
      `${sizeless.map(label).join(', ')} is sold without sizes and ${sized.map(label).join(', ')} with sizes; they can't be one product.`,
    );
  }
  // The main product must not sell one colour twice.
  const mainLive = coloursOf(input.mainId).filter((c) => !c.retired);
  const seen = new Set<string>();
  for (const c of mainLive) {
    const k = colourKey(c.colorId);
    if (seen.has(k)) {
      block(`${label(input.mainId)} lists the colour ${c.colorName ?? '"no colour"'} twice. Fix it in the product form first.`);
    }
    seen.add(k);
  }
  if (plan.blockers.length) return plan;

  // ---- colours and stock -----------------------------------------------
  const rows = new Map<string, WorkingRow>(); // main product's rows by colour
  const loadRow = (c: CColour, owner: number): WorkingRow => {
    const row: WorkingRow = {
      id: c.id,
      colorId: c.colorId,
      colorName: c.colorName,
      retired: c.retired,
      sizes: new Map(),
    };
    for (const v of variantsOfRow(c.id)) {
      const k = sizeKey(v.sizeId);
      if (row.sizes.has(k)) continue; // unique index: can't happen
      row.sizes.set(k, {
        id: v.id,
        stock: v.retired ? 0 : v.stock,
        retired: v.retired,
        owner,
        sizeId: v.sizeId,
        sizeName: v.sizeName,
        changed: false,
      });
    }
    return row;
  };
  // live row first, then lowest order: the row a colour merges into
  for (const c of [...coloursOf(input.mainId)].sort(
    (a, b) => Number(a.retired) - Number(b.retired) || byOrder(a, b),
  )) {
    const k = colourKey(c.colorId);
    if (!rows.has(k)) rows.set(k, loadRow(c, input.mainId));
  }
  let nextSort =
    Math.max(-1, ...coloursOf(input.mainId).map((c) => c.sortOrder)) + 1;

  // copies of the same garment, for the recount list: "rowId:size" -> copies
  const copies = new Map<string, { row: WorkingRow; v: WorkingVariant; list: StockCopy[] }>();
  const shared = new Map<string, Set<number>>();

  for (const otherId of input.otherIds) {
    let rowsLeft = 0;
    for (const c of coloursOf(otherId)) {
      const k = colourKey(c.colorId);
      const target = rows.get(k);
      if (!target) {
        // a colour the main product doesn't have: it moves over
        plan.colourMoves.push({ rowId: c.id, sortOrder: nextSort++ });
        const row = loadRow(c, otherId);
        rows.set(k, row);
        for (const v of row.sizes.values()) {
          plan.variantMoves.push({ variantId: v.id, productColorId: c.id });
        }
        if (!c.retired) {
          plan.newColours.push({ colour: c.colorName ?? 'No colour', fromProductId: otherId });
        }
        continue;
      }

      // the main product already has this colour: same garment
      rowsLeft += 1;
      plan.emptiedColourRows.push(c.id);
      if (!c.retired) {
        if (target.retired) {
          target.retired = false;
          plan.colourRevives.push(target.id);
        }
        const set = shared.get(k) || new Set([input.mainId]);
        set.add(otherId);
        shared.set(k, set);
      }
      for (const vb of variantsOfRow(c.id)) {
        const sk = sizeKey(vb.sizeId);
        const va = target.sizes.get(sk);
        if (!va) {
          plan.variantMoves.push({ variantId: vb.id, productColorId: target.id });
          target.sizes.set(sk, {
            id: vb.id,
            stock: vb.retired ? 0 : vb.stock,
            retired: vb.retired,
            owner: otherId,
            sizeId: vb.sizeId,
            sizeName: vb.sizeName,
            changed: false,
          });
          continue;
        }
        plan.variantMerges.push({ fromId: vb.id, intoId: va.id });
        if (vb.retired) continue; // no longer sold there: its number means nothing
        if (va.retired) {
          // the main product stopped selling this size; the other still does
          va.retired = false;
          va.stock = vb.stock;
          va.owner = otherId;
          va.changed = true;
          continue;
        }
        const key = `${target.id}:${sk}`;
        const entry =
          copies.get(key) ||
          { row: target, v: va, list: [{ productId: va.owner, stock: va.stock }] };
        entry.list.push({ productId: otherId, stock: vb.stock });
        copies.set(key, entry);
        if (vb.stock > va.stock) {
          va.stock = vb.stock;
          va.changed = true;
        }
      }
    }
    if (rowsLeft === 0) {
      const p = productById.get(otherId);
      plan.placeholderColours.push({ productId: otherId, colorId: p?.colorId ?? null });
    }
  }

  for (const row of rows.values()) {
    for (const v of row.sizes.values()) {
      if (v.changed) {
        plan.variantUpdates.push({ variantId: v.id, stock: v.stock, retired: v.retired });
      }
    }
  }
  for (const { row, v, list } of copies.values()) {
    if (new Set(list.map((c) => c.stock)).size > 1) {
      plan.differing.push({
        colour: row.colorName ?? 'No colour',
        size: v.sizeName ?? 'No size',
        copies: list,
        result: v.stock,
      });
    }
  }
  for (const [k, set] of shared) {
    const row = rows.get(k);
    plan.sharedColours.push({ colour: row?.colorName ?? 'No colour', productIds: [...set] });
  }

  // ---- one price per size --------------------------------------------
  const priceOf = (pid: number, sizeId: number | null): number | null => {
    const p = productById.get(pid);
    const live = liveVariantsOf(pid)
      .filter((v) => v.sizeId === sizeId)
      .sort((a, b) => a.productColorId - b.productColorId || a.id - b.id);
    if (!live.length || !p) return null;
    return live[0].priceOverride ?? p.sellingPrice;
  };
  const sizeIds = new Map<string, { sizeId: number | null; name: string }>();
  for (const id of ids) {
    for (const v of input.variants.filter((x) => x.productId === id)) {
      sizeIds.set(sizeKey(v.sizeId), { sizeId: v.sizeId, name: v.sizeName ?? 'No size' });
    }
  }
  for (const { sizeId, name } of sizeIds.values()) {
    let final: number | null = null;
    for (const id of ids) {
      final = priceOf(id, sizeId);
      if (final !== null) break;
    }
    if (final === null) {
      // only retired variants have this size: keep the main product's rule
      plan.sizePrices.push({ sizeId, priceOverride: null });
      continue;
    }
    plan.sizePrices.push({
      sizeId,
      priceOverride: final === main.sellingPrice ? null : final,
    });
    for (const id of input.otherIds) {
      const was = priceOf(id, sizeId);
      if (was !== null && was !== final) {
        plan.priceChanges.push({ productId: id, size: name, sizeId, from: was, to: final });
      }
    }
  }
  for (const id of input.otherIds) {
    const p = productById.get(id);
    for (const field of ['discountPercentage', 'vatPercentage'] as const) {
      if (Number(p[field]) !== Number(main[field])) {
        plan.productChanges.push({ productId: id, field, from: Number(p[field]), to: Number(main[field]) });
      }
    }
  }
  plan.needsPriceConsent = plan.priceChanges.length > 0 || plan.productChanges.length > 0;

  // ---- listings ----------------------------------------------------------
  const listed = new Set(
    input.listings
      .filter((l) => l.productId === input.mainId)
      .map((l) => `${l.categoryId}:${sizeKey(l.sizeId)}`),
  );
  for (const id of input.otherIds) {
    for (const l of input.listings.filter((x) => x.productId === id).sort((a, b) => a.id - b.id)) {
      const k = `${l.categoryId}:${sizeKey(l.sizeId)}`;
      if (listed.has(k)) {
        plan.listingDeletes.push(l.id);
      } else {
        listed.add(k);
        plan.listingMoves.push(l.id);
      }
    }
  }

  // Every type lists every size. Only sizes some product already listed AND
  // still sells (a live size after combining): a size nobody listed, or one
  // no colour sells, is never put on sale by this.
  const liveSizes = new Set<number>();
  // (the same test as the "a listed size has nothing to sell" check)
  for (const row of rows.values()) {
    for (const v of row.sizes.values()) {
      if (!v.retired && v.sizeId !== null) liveSizes.add(v.sizeId);
    }
  }
  const groupListings = input.listings.filter((l) => ids.includes(l.productId));
  const typeName = new Map<number, string>();
  const sizeName = new Map<number, string>();
  for (const v of input.variants) {
    if (v.sizeId !== null && v.sizeName) sizeName.set(v.sizeId, v.sizeName);
  }
  for (const l of groupListings) {
    if (l.categoryId !== null && !typeName.has(l.categoryId)) {
      typeName.set(l.categoryId, l.categoryName ?? `Type #${l.categoryId}`);
    }
    if (l.sizeId !== null && l.sizeName) sizeName.set(l.sizeId, l.sizeName);
  }
  const allSizes = [
    ...new Set(groupListings.map((l) => l.sizeId).filter((s) => s !== null && liveSizes.has(s))),
  ].sort((a, b) => a - b);
  const types = [...typeName.keys()].sort((a, b) => a - b);
  for (const categoryId of types) {
    const added: string[] = [];
    for (const sizeId of allSizes) {
      if (listed.has(`${categoryId}:${sizeKey(sizeId)}`)) continue;
      listed.add(`${categoryId}:${sizeKey(sizeId)}`);
      plan.listingInserts.push({ categoryId, sizeId });
      added.push(sizeName.get(sizeId) ?? `Size #${sizeId}`);
    }
    if (added.length) plan.addedSizes.push({ type: typeName.get(categoryId), sizes: added });
  }

  // ---- photos ------------------------------------------------------------
  // A photo is its file: the same file on two products is one photo.
  const drop = new Set((options.dropPhotos || []).map(String));
  const colourOfRow = new Map<number, string | null>();
  for (const c of input.colours) colourOfRow.set(c.id, c.colorName ?? 'No colour');
  const listed2 = new Set<string>();
  const offer = (pc: Omit<PhotoChoice, 'locked'>, locked = false) => {
    if (listed2.has(pc.filename)) return;
    listed2.add(pc.filename);
    plan.photos.push({ ...pc, locked });
  };
  if (main.filename) {
    offer({ filename: main.filename, thumb: main.thumbImage, productId: main.id, colour: null, featured: true }, true);
  }
  if (main.filename && drop.has(main.filename)) {
    block("The main product's featured photo always stays. Change it in the product form if you want another one.");
  }
  const mainPics = input.pictures
    .filter((p) => p.productId === input.mainId)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  for (const pic of mainPics) {
    offer(
      {
        filename: pic.filename,
        thumb: pic.thumb ?? null,
        productId: pic.productId,
        colour: pic.productColorId !== null ? colourOfRow.get(pic.productColorId) ?? null : null,
        featured: !!pic.isThumbnail,
      },
      !!pic.isThumbnail,
    );
    if (!drop.has(pic.filename)) continue;
    if (pic.isThumbnail || pic.filename === main.filename) {
      block("The main product's featured photo always stays. Change it in the product form if you want another one.");
      continue;
    }
    // the main product's own rows that the admin unticked
    plan.pictureDeletes.push(pic.id);
  }
  const mainFiles = new Set(
    [main.filename, ...mainPics.map((p) => p.filename)].filter(Boolean),
  );
  const rowMap = new Map<number, number>(); // other's colour row -> main row
  for (const otherId of input.otherIds) {
    for (const c of coloursOf(otherId)) {
      rowMap.set(c.id, rows.get(colourKey(c.colorId))?.id ?? c.id);
    }
  }
  // Photos keep their order; ones added to a colour (or to the main
  // product's own photos) come after what is already there.
  const moved = new Set(plan.colourMoves.map((m) => m.rowId));
  const nextOrder = new Map<string, number>(); // colour row ('own' = none) -> next
  const orderFor = (row: number | null) => {
    const k = row === null ? 'own' : String(row);
    if (!nextOrder.has(k)) {
      const existing = input.pictures
        .filter((x) => x.productId === input.mainId && x.productColorId === row)
        .map((x) => x.sortOrder);
      // a colour that just moved over has no photos of the main product
      nextOrder.set(k, row !== null && moved.has(row) ? 0 : Math.max(-1, ...existing) + 1);
    }
    const n = nextOrder.get(k);
    nextOrder.set(k, n + 1);
    return n;
  };
  for (const otherId of input.otherIds) {
    const p = productById.get(otherId);
    // Its own (colour-less) photos and featured image show its colour: they
    // go with that colour when the colour is new to the main product; when
    // the main product already had the colour they become its own photos.
    const live = coloursOf(otherId).filter((c) => !c.retired);
    const ownGoesTo = live.length === 1 && moved.has(live[0].id) ? live[0].id : null;
    const ownColour = ownGoesTo !== null ? colourOfRow.get(ownGoesTo) ?? null : null;

    if (p.filename) {
      offer({ filename: p.filename, thumb: p.thumbImage, productId: otherId, colour: ownColour, featured: true });
    }
    if (p.filename && !mainFiles.has(p.filename) && !drop.has(p.filename)) {
      mainFiles.add(p.filename);
      plan.pictureInserts.push({
        fromProductId: otherId,
        filename: p.filename,
        thumb: p.thumbImage,
        productColorId: ownGoesTo,
        sortOrder: orderFor(ownGoesTo),
      });
    }
    const pics = input.pictures
      .filter((x) => x.productId === otherId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
    for (const pic of pics) {
      const colourRow =
        pic.productColorId !== null ? rowMap.get(pic.productColorId) ?? null : ownGoesTo;
      offer({
        filename: pic.filename,
        thumb: pic.thumb ?? null,
        productId: otherId,
        colour: colourRow !== null ? colourOfRow.get(colourRow) ?? null : null,
        featured: false,
      });
      if (mainFiles.has(pic.filename) || drop.has(pic.filename)) {
        plan.pictureDeletes.push(pic.id);
        continue;
      }
      mainFiles.add(pic.filename);
      plan.pictureMoves.push({ id: pic.id, productColorId: colourRow, sortOrder: orderFor(colourRow) });
    }
  }

  // A photo the admin unticked must be one the review showed: a stale page
  // (the photos changed since) is caught by the fingerprint; this catches
  // a request naming files that were never offered.
  const unknown = [...drop].filter((f) => !listed2.has(f));
  if (unknown.length) block('Some unticked photos are not photos of these products. Review again.');

  return plan;
}

/**
 * Everything the plan depends on except stock (stock changes with every
 * order, and the highest-copy rule is applied to the stock at the moment of
 * combining). The admin's confirmation carries the preview's fingerprint;
 * if a colour, size, price or listing changed since, the combine is refused
 * and the admin reviews again.
 */
export function combineFingerprint(input: CombineInput): string {
  const sortById = <T extends { id: number }>(xs: T[]) => [...xs].sort((a, b) => a.id - b.id);
  const data = {
    mainId: input.mainId,
    otherIds: input.otherIds,
    products: sortById(input.products).map((p) => [
      p.id, p.name, p.sellingPrice, p.discountPercentage, p.vatPercentage, p.colorId,
      p.filename, p.mergedIntoId, p.couples,
    ]),
    colours: sortById(input.colours).map((c) => [c.id, c.productId, c.colorId, c.retired, c.sortOrder]),
    variants: sortById(input.variants).map((v) => [
      v.id, v.productId, v.productColorId, v.sizeId, v.retired, v.priceOverride,
    ]),
    listings: sortById(input.listings).map((l) => [l.id, l.productId, l.categoryId, l.sizeId]),
    pictures: sortById(input.pictures).map((p) => [
      p.id, p.productId, p.productColorId, p.filename, !!p.isThumbnail,
    ]),
  };
  return createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24);
}

/* ------------------------------------------------------------------ */
/* Suggestions: products that look like one design                     */
/* ------------------------------------------------------------------ */

// Words that say who it is for, not what it is.
const GENDER_WORDS = [
  'men', 'mens', "men's", 'man', 'male', 'gents',
  'women', 'womens', "women's", 'woman', 'female', 'ladies', 'lady',
  'boys', 'boy', "boy's", 'girls', 'girl', "girl's", 'unisex', 'for',
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The name without colour words and Men/Women words, lower case. Two
 * products with the same result look like the same design.
 * `colourNames`: every colour's name (colors table).
 */
export function designName(name: string, colourNames: string[]): string {
  let s = ` ${String(name ?? '').toLowerCase().replace(/[â€™`]/g, "'")} `;
  s = s.replace(/[()[\]{}|/\\,.:;!?"_+&-]+/g, ' ');
  const colours = [...new Set(colourNames.map((c) => String(c ?? '').toLowerCase().trim()))]
    .filter((c) => c.length > 1)
    .sort((a, b) => b.length - a.length);
  for (const c of colours) {
    const words = c.replace(/[()[\]{}|/\\,.:;!?"_+&-]+/g, ' ').trim().split(/\s+/).map(escapeRe);
    s = s.replace(new RegExp(`(?<=\\s)${words.join('\\s+')}(?=\\s)`, 'g'), ' ');
  }
  for (const w of GENDER_WORDS) {
    s = s.replace(new RegExp(`(?<=\\s)${escapeRe(w)}(?=\\s)`, 'g'), ' ');
  }
  return s.replace(/'/g, '').replace(/\s+/g, ' ').trim();
}

export interface SuggestProduct {
  id: number;
  name: string;
  mergedIntoId: number | null;
  couples: boolean;
  // the colours it sells (null = "No colour"); used by `sameColour`
  colourIds?: (number | null)[];
}

const colourSetKey = (ids: (number | null)[]) => {
  const list = [...new Set((ids.length ? ids : [null]).map((c) => (c === null ? 'none' : String(c))))];
  return list.sort().join('+');
};

/**
 * Groups of 2+ products with the same design name. With `sameColour` a group
 * also needs exactly the same colours, so a suggestion is one garment split
 * up by size / Men-Women line only (the admin's "Same colour only" filter).
 * Combined and Couples products are left out; `dismissed` = keys the admin
 * said "not the same" to (a key is the sorted ids, so a new product joining
 * brings it back).
 */
export function suggestGroups(
  products: SuggestProduct[],
  colourNames: string[],
  dismissed: Set<string> = new Set(),
  { sameColour = false }: { sameColour?: boolean } = {},
): { key: string; design: string; productIds: number[] }[] {
  const groups = new Map<string, number[]>();
  for (const p of products) {
    if (p.mergedIntoId !== null || p.couples) continue;
    const design = designName(p.name, colourNames);
    if (design.replace(/\s/g, '').length < 3) continue;
    const k = sameColour ? `${design}|${colourSetKey(p.colourIds || [])}` : `${design}|`;
    groups.set(k, [...(groups.get(k) || []), p.id]);
  }
  const out = [];
  for (const [k, idsRaw] of groups) {
    const design = k.slice(0, k.lastIndexOf('|'));
    const productIds = [...idsRaw].sort((a, b) => a - b);
    if (productIds.length < 2) continue;
    const key = productIds.join(',');
    if (dismissed.has(key)) continue;
    out.push({ key, design, productIds });
  }
  return out.sort((a, b) => a.design.localeCompare(b.design));
}
