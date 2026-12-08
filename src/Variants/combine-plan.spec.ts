import {
  CColour,
  CListing,
  CPicture,
  CProduct,
  CVariant,
  CombineInput,
  combineFingerprint,
  designName,
  planCombine,
  suggestGroups,
} from './combine-plan';

// Sizes and colours by id
const S = 1, M = 2, L = 3, XL = 4;
const sizeName = { [S]: 'S', [M]: 'M', [L]: 'L', [XL]: 'XL' };
const BLACK = 10, WHITE = 11, RED = 12;
const colourName = { [BLACK]: 'Black', [WHITE]: 'White', [RED]: 'Red' };
const MEN = 100, WOMEN = 101, WINTER = 102;

let nextId = 1000;
const id = () => ++nextId;

interface Built {
  products: CProduct[];
  colours: CColour[];
  variants: CVariant[];
  listings: CListing[];
  pictures: CPicture[];
}

const world = (): Built => ({ products: [], colours: [], variants: [], listings: [], pictures: [] });

/** One product: colours -> { size: stock | [stock, retired] }, listed in `types`. */
function product(
  w: Built,
  pid: number,
  colours: [number | null, Record<number, number | [number, boolean]>, { retired?: boolean }?][],
  {
    price = 1000,
    discount = 0,
    vat = 0,
    types = [MEN],
    overrides = {} as Record<number, number>,
    pictures = [] as [string, number | null][], // [file, colourIndex | null]
    filename = `p${pid}.jpg`,
    mergedIntoId = null as number | null,
    couples = false,
  } = {},
) {
  w.products.push({
    id: pid,
    name: `Tee ${pid}`,
    sellingPrice: price,
    discountPercentage: discount,
    vatPercentage: vat,
    colorId: colours[0]?.[0] ?? null,
    filename,
    thumbImage: filename ? `t-${filename}` : null,
    mergedIntoId,
    couples,
  });
  const rowIds: number[] = [];
  colours.forEach(([colorId, sizes, opts], i) => {
    const rowId = id();
    rowIds.push(rowId);
    w.colours.push({
      id: rowId,
      productId: pid,
      colorId,
      colorName: colorId === null ? null : colourName[colorId],
      retired: !!opts?.retired,
      sortOrder: i,
    });
    for (const [sid, v] of Object.entries(sizes)) {
      const [stock, retired] = Array.isArray(v) ? v : [v, false];
      w.variants.push({
        id: id(),
        productId: pid,
        productColorId: rowId,
        sizeId: sid === 'null' ? null : Number(sid),
        sizeName: sid === 'null' ? null : sizeName[Number(sid)],
        stock,
        retired: retired || !!opts?.retired,
        priceOverride: overrides[Number(sid)] ?? null,
      });
    }
  });
  const sizeIds = [...new Set(w.variants.filter((v) => v.productId === pid).map((v) => v.sizeId))];
  for (const t of types) {
    for (const s of sizeIds) w.listings.push({ id: id(), productId: pid, categoryId: t, sizeId: s });
  }
  pictures.forEach(([file, colourIndex], i) =>
    w.pictures.push({
      id: id(),
      productId: pid,
      productColorId: colourIndex === null ? null : rowIds[colourIndex],
      filename: file,
      sortOrder: i,
    }),
  );
  return rowIds;
}

const input = (w: Built, mainId: number, otherIds: number[]): CombineInput => ({
  mainId,
  otherIds,
  ...w,
});

const vOf = (w: Built, pid: number, colorId: number | null, sid: number | null) => {
  const row = w.colours.find((c) => c.productId === pid && c.colorId === colorId);
  return w.variants.find((v) => v.productColorId === row.id && v.sizeId === sid);
};

describe('planCombine: a colour the main product does not have', () => {
  const w = world();
  const [aBlack] = product(w, 1, [[BLACK, { [S]: 5, [M]: 4 }]], {
    types: [MEN],
    pictures: [['a1.jpg', null]],
  });
  const [bWhite] = product(w, 2, [[WHITE, { [S]: 3, [L]: 2 }]], {
    types: [MEN, WOMEN],
    pictures: [['b1.jpg', null], ['b2.jpg', null]],
  });
  const plan = planCombine(input(w, 1, [2]));

  it('moves the colour row after the main product\'s colours, with all its sizes', () => {
    expect(plan.blockers).toEqual([]);
    expect(plan.colourMoves).toEqual([{ rowId: bWhite, sortOrder: 1 }]);
    expect(plan.variantMoves.map((m) => m.productColorId)).toEqual([bWhite, bWhite]);
    expect(plan.variantMerges).toEqual([]);
    expect(plan.variantUpdates).toEqual([]);
    expect(plan.newColours).toEqual([{ colour: 'White', fromProductId: 2 }]);
    expect(plan.differing).toEqual([]);
  });

  it('gives the other product a retired placeholder colour row (it has none left)', () => {
    expect(plan.emptiedColourRows).toEqual([]);
    expect(plan.placeholderColours).toEqual([{ productId: 2, colorId: WHITE }]);
  });

  it('moves listings the main product lacks and drops duplicates', () => {
    const b = w.listings.filter((l) => l.productId === 2);
    const dup = b.find((l) => l.categoryId === MEN && l.sizeId === S);
    expect(plan.listingDeletes).toEqual([dup.id]);
    expect(plan.listingMoves.sort()).toEqual(b.filter((l) => l !== dup).map((l) => l.id).sort());
  });

  it('its featured image and own photos become the photos of that colour, in order', () => {
    expect(plan.pictureInserts).toEqual([
      { fromProductId: 2, filename: 'p2.jpg', thumb: 't-p2.jpg', productColorId: bWhite, sortOrder: 0 },
    ]);
    expect(plan.pictureMoves.map((m) => [m.productColorId, m.sortOrder])).toEqual([
      [bWhite, 1],
      [bWhite, 2],
    ]);
    expect(plan.pictureDeletes).toEqual([]);
    expect(aBlack).toBeDefined();
  });

  it('same price: nothing for the admin to agree to', () => {
    expect(plan.priceChanges).toEqual([]);
    expect(plan.productChanges).toEqual([]);
    expect(plan.needsPriceConsent).toBe(false);
    expect(plan.sizePrices.every((p) => p.priceOverride === null)).toBe(true);
  });
});

describe('planCombine: the same colour (Men and Women of one design)', () => {
  const w = world();
  product(w, 1, [[BLACK, { [S]: 5, [M]: 4, [L]: 2 }]], { types: [MEN] });
  const [bRow] = product(w, 2, [[BLACK, { [S]: 3, [M]: 4, [XL]: 6 }]], {
    types: [WOMEN],
    pictures: [['b1.jpg', null]],
  });
  const plan = planCombine(input(w, 1, [2]));

  it('each size keeps the HIGHEST number, never the sum (main already higher: unchanged)', () => {
    expect(plan.variantUpdates).toEqual([]);
  });

  it('the other product\'s higher number is taken', () => {
    const w2 = world();
    product(w2, 1, [[BLACK, { [S]: 2, [M]: 4 }]]);
    product(w2, 2, [[BLACK, { [S]: 9, [M]: 1 }]]);
    const p2 = planCombine(input(w2, 1, [2]));
    expect(p2.variantUpdates).toEqual([{ variantId: vOf(w2, 1, BLACK, S).id, stock: 9, retired: false }]);
    expect(p2.differing.map((d) => [d.size, d.result])).toEqual([['S', 9], ['M', 4]]);
  });

  it('lists sizes whose numbers differed for a recount (equal ones are not listed)', () => {
    expect(plan.differing).toEqual([
      { colour: 'Black', size: 'S', copies: [{ productId: 1, stock: 5 }, { productId: 2, stock: 3 }], result: 5 },
    ]);
  });

  it('every type lists every size: Men gets XL, Women gets L', () => {
    expect(plan.listingInserts).toEqual([
      { categoryId: MEN, sizeId: XL },
      { categoryId: WOMEN, sizeId: L },
    ]);
  });

  it('folds matching sizes into the main product\'s variant; a size only the other has moves', () => {
    const aRow = w.colours.find((c) => c.productId === 1).id;
    expect(plan.variantMerges).toEqual([
      { fromId: vOf(w, 2, BLACK, S).id, intoId: vOf(w, 1, BLACK, S).id },
      { fromId: vOf(w, 2, BLACK, M).id, intoId: vOf(w, 1, BLACK, M).id },
    ]);
    expect(plan.variantMoves).toEqual([{ variantId: vOf(w, 2, BLACK, XL).id, productColorId: aRow }]);
  });

  it('keeps the emptied colour row on the other product (retired), so no placeholder', () => {
    expect(plan.emptiedColourRows).toEqual([bRow]);
    expect(plan.placeholderColours).toEqual([]);
    expect(plan.colourMoves).toEqual([]);
    expect(plan.sharedColours).toEqual([{ colour: 'Black', productIds: [1, 2] }]);
  });

  it('its photos become the main product\'s own photos, after the existing ones', () => {
    expect(plan.pictureInserts.map((p) => [p.filename, p.productColorId])).toEqual([['p2.jpg', null]]);
    expect(plan.pictureMoves.map((p) => p.productColorId)).toEqual([null]);
  });
});

describe('planCombine: retired sizes', () => {
  it('a size the main product stopped selling comes back with the other product\'s stock', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5, [M]: [0, true] }]]);
    product(w, 2, [[BLACK, { [S]: 5, [M]: 7 }]]);
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.variantUpdates).toEqual([{ variantId: vOf(w, 1, BLACK, M).id, stock: 7, retired: false }]);
    expect(plan.differing).toEqual([]);
  });

  it('a size the other product stopped selling changes nothing (its lines still move)', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]]);
    product(w, 2, [[BLACK, { [S]: [0, true], [M]: 2 }]]);
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.variantUpdates).toEqual([]);
    expect(plan.variantMerges).toEqual([{ fromId: vOf(w, 2, BLACK, S).id, intoId: vOf(w, 1, BLACK, S).id }]);
  });

  it('a colour the main product retired is revived when the other still sells it', () => {
    const w = world();
    const [, aWhite] = product(w, 1, [[BLACK, { [S]: 5 }], [WHITE, { [S]: 1 }, { retired: true }]]);
    product(w, 2, [[WHITE, { [S]: 4 }]]);
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.colourRevives).toEqual([aWhite]);
    expect(plan.colourMoves).toEqual([]);
    expect(plan.variantUpdates).toEqual([{ variantId: vOf(w, 1, WHITE, S).id, stock: 4, retired: false }]);
  });
});

describe('planCombine: three products', () => {
  it('two others with the same new colour: the second folds into the first (highest)', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]]);
    const [b] = product(w, 2, [[WHITE, { [S]: 2, [M]: 1 }]]);
    const [c] = product(w, 3, [[WHITE, { [S]: 6 }]]);
    const plan = planCombine(input(w, 1, [2, 3]));
    expect(plan.colourMoves).toEqual([{ rowId: b, sortOrder: 1 }]);
    expect(plan.emptiedColourRows).toEqual([c]);
    expect(plan.variantMerges).toEqual([{ fromId: vOf(w, 3, WHITE, S).id, intoId: vOf(w, 2, WHITE, S).id }]);
    expect(plan.variantUpdates).toEqual([{ variantId: vOf(w, 2, WHITE, S).id, stock: 6, retired: false }]);
    expect(plan.differing).toEqual([
      { colour: 'White', size: 'S', copies: [{ productId: 2, stock: 2 }, { productId: 3, stock: 6 }], result: 6 },
    ]);
    expect(plan.placeholderColours).toEqual([{ productId: 2, colorId: WHITE }]);
  });
});

describe('planCombine: prices', () => {
  it('another product\'s different price is listed and needs the admin\'s consent', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]], { price: 1000 });
    product(w, 2, [[WHITE, { [S]: 5 }]], { price: 1200 });
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.priceChanges).toEqual([{ productId: 2, size: 'S', sizeId: S, from: 1200, to: 1000 }]);
    expect(plan.needsPriceConsent).toBe(true);
    expect(plan.sizePrices).toEqual([{ sizeId: S, priceOverride: null }]);
  });

  it('a size only the other product has keeps its own price (as the size\'s price)', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]], { price: 1000 });
    product(w, 2, [[WHITE, { [S]: 5, [XL]: 3 }]], { price: 1000, overrides: { [XL]: 1300 } });
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.priceChanges).toEqual([]);
    expect(plan.needsPriceConsent).toBe(false);
    expect(plan.sizePrices).toEqual(
      expect.arrayContaining([
        { sizeId: S, priceOverride: null },
        { sizeId: XL, priceOverride: 1300 },
      ]),
    );
  });

  it('the main product\'s own size price wins', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5, [XL]: 1 }]], { price: 1000, overrides: { [XL]: 1250 } });
    product(w, 2, [[WHITE, { [XL]: 5 }]], { price: 1000, overrides: { [XL]: 1300 } });
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.sizePrices).toEqual(expect.arrayContaining([{ sizeId: XL, priceOverride: 1250 }]));
    expect(plan.priceChanges).toEqual([{ productId: 2, size: 'XL', sizeId: XL, from: 1300, to: 1250 }]);
  });

  it('a different discount or VAT needs consent too', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]], { discount: 10 });
    product(w, 2, [[WHITE, { [S]: 5 }]], { discount: 0, vat: 5 });
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.productChanges).toEqual([
      { productId: 2, field: 'discountPercentage', from: 0, to: 10 },
      { productId: 2, field: 'vatPercentage', from: 5, to: 0 },
    ]);
    expect(plan.needsPriceConsent).toBe(true);
  });
});

describe('planCombine: refuses', () => {
  const blockersOf = (setup: (w: Built) => void, main = 1, others = [2]) => {
    const w = world();
    setup(w);
    return planCombine(input(w, main, others)).blockers;
  };

  it('a product without a colour next to coloured ones', () => {
    expect(
      blockersOf((w) => {
        product(w, 1, [[BLACK, { [S]: 5 }]]);
        product(w, 2, [[null, { [S]: 5 }]]);
      }),
    ).toEqual([expect.stringMatching(/has no colour/)]);
  });

  it('but two products both without a colour are the same garment', () => {
    expect(
      blockersOf((w) => {
        product(w, 1, [[null, { [S]: 5 }]]);
        product(w, 2, [[null, { [S]: 3 }]]);
      }),
    ).toEqual([]);
  });

  it('sold without sizes next to sized', () => {
    expect(
      blockersOf((w) => {
        product(w, 1, [[BLACK, { [S]: 5 }]]);
        product(w, 2, [[WHITE, { null: 5 } as any]]);
      }),
    ).toEqual([expect.stringMatching(/without sizes/)]);
  });

  it('Couples products, combined products, unknown or repeated ids, nothing to combine', () => {
    expect(
      blockersOf((w) => {
        product(w, 1, [[BLACK, { [S]: 5 }]]);
        product(w, 2, [[WHITE, { [S]: 5 }]], { couples: true });
      }),
    ).toEqual([expect.stringMatching(/Couples/)]);
    expect(
      blockersOf((w) => {
        product(w, 1, [[BLACK, { [S]: 5 }]]);
        product(w, 2, [[WHITE, { [S]: 5 }]], { mergedIntoId: 9 });
      }),
    ).toEqual([expect.stringMatching(/already combined into #9/)]);
    expect(blockersOf((w) => product(w, 1, [[BLACK, { [S]: 5 }]]), 1, [77])).toEqual([
      'Product #77 was not found.',
    ]);
    expect(blockersOf((w) => product(w, 1, [[BLACK, { [S]: 5 }]]), 1, [1])).toEqual([
      'A product is chosen twice.',
    ]);
    expect(blockersOf((w) => product(w, 1, [[BLACK, { [S]: 5 }]]), 1, [])).toEqual([
      expect.stringMatching(/at least one/),
    ]);
  });

  it('a main product that lists one colour twice', () => {
    expect(
      blockersOf((w) => {
        product(w, 1, [[BLACK, { [S]: 5 }], [BLACK, { [M]: 1 }]]);
        product(w, 2, [[WHITE, { [S]: 5 }]]);
      }),
    ).toEqual([expect.stringMatching(/twice/)]);
  });
});

describe('planCombine: photos already on the main product', () => {
  it('drops the duplicate row (never the file) and does not insert the featured image twice', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]], { filename: 'same.jpg', pictures: [['x.jpg', null]] });
    product(w, 2, [[WHITE, { [S]: 5 }]], { filename: 'same.jpg', pictures: [['x.jpg', null], ['y.jpg', null]] });
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.pictureInserts).toEqual([]);
    const b = w.pictures.filter((p) => p.productId === 2);
    expect(plan.pictureDeletes).toEqual([b[0].id]);
    expect(plan.pictureMoves.map((p) => p.id)).toEqual([b[1].id]);
  });
});

describe('planCombine: every type lists every size (Adult + Big Boss)', () => {
  const ADULT = 200, BIGBOSS = 201;
  it('both types get the other\'s sizes; a size nobody sells is never added', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5, [M]: 4, [L]: [0, true] }]], { types: [ADULT] });
    product(w, 2, [[BLACK, { [XL]: 3 }]], { types: [BIGBOSS] });
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.blockers).toEqual([]);
    // L is retired everywhere: Big Boss does not get it
    expect(plan.listingInserts).toEqual([
      { categoryId: ADULT, sizeId: XL },
      { categoryId: BIGBOSS, sizeId: S },
      { categoryId: BIGBOSS, sizeId: M },
    ]);
    expect(plan.addedSizes).toEqual([
      { type: `Type #${ADULT}`, sizes: ['XL'] },
      { type: `Type #${BIGBOSS}`, sizes: ['S', 'M'] },
    ]);
  });

  it('nothing to add when every type already lists every size', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]], { types: [ADULT, BIGBOSS] });
    product(w, 2, [[WHITE, { [S]: 5 }]], { types: [ADULT] });
    expect(planCombine(input(w, 1, [2])).listingInserts).toEqual([]);
  });

  it('a type with no sizes (sold without sizes) gets none', () => {
    const w = world();
    product(w, 1, [[BLACK, { null: 5 } as any]], { types: [ADULT] });
    product(w, 2, [[WHITE, { null: 2 } as any]], { types: [BIGBOSS] });
    expect(planCombine(input(w, 1, [2])).listingInserts).toEqual([]);
  });
});

describe('planCombine: the admin picks the photos', () => {
  const setup = () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]], { filename: 'main.jpg', pictures: [['m1.jpg', null], ['m2.jpg', 0]] });
    product(w, 2, [[WHITE, { [S]: 5 }]], { filename: 'b.jpg', pictures: [['b1.jpg', 0], ['m1.jpg', null]] });
    return w;
  };

  it('offers every photo once, the main card photo locked, in show order', () => {
    const plan = planCombine(input(setup(), 1, [2]));
    expect(plan.photos.map((p) => [p.filename, p.productId, p.colour, p.locked])).toEqual([
      ['main.jpg', 1, null, true],
      ['m1.jpg', 1, null, false],
      ['m2.jpg', 1, 'Black', false],
      ['b.jpg', 2, 'White', false],
      ['b1.jpg', 2, 'White', false],
    ]);
  });

  it('unticked photos are left out: others\' rows deleted, featured not inserted, main rows deleted', () => {
    const w = setup();
    const plan = planCombine(input(w, 1, [2]), { dropPhotos: ['b.jpg', 'b1.jpg', 'm2.jpg'] });
    expect(plan.blockers).toEqual([]);
    expect(plan.pictureInserts).toEqual([]);
    expect(plan.pictureMoves).toEqual([]);
    const id = (pid: number, f: string) => w.pictures.find((p) => p.productId === pid && p.filename === f).id;
    expect(plan.pictureDeletes.sort()).toEqual([id(1, 'm2.jpg'), id(2, 'b1.jpg'), id(2, 'm1.jpg')].sort());
  });

  it('nothing unticked: same as before (only duplicates dropped)', () => {
    const w = setup();
    const plan = planCombine(input(w, 1, [2]));
    expect(plan.pictureInserts.map((p) => p.filename)).toEqual(['b.jpg']);
    expect(plan.pictureMoves.length).toBe(1);
    expect(plan.pictureDeletes).toEqual([w.pictures.find((p) => p.productId === 2 && p.filename === 'm1.jpg').id]);
  });

  it('refuses to drop the main card photo, a featured row, or a photo that was not offered', () => {
    const w = setup();
    expect(planCombine(input(w, 1, [2]), { dropPhotos: ['main.jpg'] }).blockers).toEqual([
      expect.stringMatching(/featured photo always stays/),
    ]);
    w.pictures.find((p) => p.filename === 'm2.jpg').isThumbnail = true;
    expect(planCombine(input(w, 1, [2]), { dropPhotos: ['m2.jpg'] }).blockers).toEqual([
      expect.stringMatching(/featured photo always stays/),
    ]);
    expect(planCombine(input(w, 1, [2]), { dropPhotos: ['elsewhere.jpg'] }).blockers).toEqual([
      expect.stringMatching(/not photos of these products/),
    ]);
  });
});

describe('combineFingerprint', () => {
  it('ignores stock (orders keep coming) but sees a price or colour change', () => {
    const w = world();
    product(w, 1, [[BLACK, { [S]: 5 }]]);
    product(w, 2, [[WHITE, { [S]: 5 }]]);
    const a = combineFingerprint(input(w, 1, [2]));
    w.variants[0].stock = 1;
    expect(combineFingerprint(input(w, 1, [2]))).toBe(a);
    w.products[1].sellingPrice = 999;
    const b = combineFingerprint(input(w, 1, [2]));
    expect(b).not.toBe(a);
    w.colours[1].colorId = RED;
    expect(combineFingerprint(input(w, 1, [2]))).not.toBe(b);
    expect(combineFingerprint(input(w, 2, [1]))).not.toBe(combineFingerprint(input(w, 1, [2])));
  });
});

describe('suggestions', () => {
  const colours = ['Black', 'White', 'Ash Black', 'Navy Blue', 'Red'];

  it('designName drops colour and Men/Women words', () => {
    expect(designName('Ash Black Signature Stripped Drop', colours)).toBe('signature stripped drop');
    expect(designName('White Signature Stripped Drop', colours)).toBe('signature stripped drop');
    expect(designName("Doomsday Hoodie (Men's)", colours)).toBe('doomsday hoodie');
    expect(designName('Doomsday Hoodie - Women', colours)).toBe('doomsday hoodie');
    expect(designName('Navy  Blue Raven Zipper for Men', colours)).toBe('raven zipper');
    // only whole words: "Redemption" is not "Red"
    expect(designName('Redemption Tee', colours)).toBe('redemption tee');
  });

  const B = 1;
  const W = 2;
  const p = (id: number, name: string, colourIds: (number | null)[], extra = {}) => ({
    id, name, mergedIntoId: null, couples: false, colourIds, ...extra,
  });

  it('groups 2+ products, leaves out combined / Couples / dismissed ones', () => {
    const groups = suggestGroups(
      [
        p(3, 'White Signature Drop', [W]),
        p(1, 'Black Signature Drop', [B]),
        p(2, 'Doomsday Hoodie Men', [B]),
        p(4, 'Doomsday Hoodie Women', [B]),
        p(5, 'Doomsday Hoodie', [B], { mergedIntoId: 2 }),
        p(6, 'Solo Tee', [B]),
        p(7, 'Love Couple Tee Red', [B], { couples: true }),
        p(8, 'Love Couple Tee Black', [B], { couples: true }),
        p(9, 'Black', [B]),
        p(10, 'White', [B]),
      ],
      colours,
    );
    expect(groups).toEqual([
      { key: '2,4', design: 'doomsday hoodie', productIds: [2, 4] },
      { key: '1,3', design: 'signature drop', productIds: [1, 3] },
    ]);
    const dismissed = suggestGroups(
      [p(1, 'Black Signature Drop', [B]), p(3, 'Black Signature Drop', [B])],
      colours,
      new Set(['1,3']),
    );
    expect(dismissed).toEqual([]);
  });

  it('sameColour: never puts different colours together (only size / Men-Women differences)', () => {
    const groups = suggestGroups(
      [
        p(1, 'Black Signature Drop', [B]),
        p(2, 'White Signature Drop', [W]),
        p(3, 'Signature Drop Men', [B]),
        p(4, 'Signature Drop Women', [W]),
        p(5, 'Raven Tee', [B, W]),
        p(6, 'Raven Tee', [W, B]),
        p(7, 'Raven Tee', [B]),
        p(8, 'Plain Tee', [null]),
        p(9, 'Plain Tee', []),
        p(10, 'Plain Tee', [B]),
      ],
      colours,
      new Set(),
      { sameColour: true },
    );
    expect(groups).toEqual([
      { key: '8,9', design: 'plain tee', productIds: [8, 9] },
      { key: '5,6', design: 'raven tee', productIds: [5, 6] },
      { key: '1,3', design: 'signature drop', productIds: [1, 3] },
      { key: '2,4', design: 'signature drop', productIds: [2, 4] },
    ]);
  });
});
