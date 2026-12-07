import {
  planProductMigration,
  parseCatsInfo,
  stockFromLegacyForm,
  planVariantChanges,
  basePriceOf,
  toStock,
  ExistingVariant,
} from './variant-stock.plan';

const row = (
  id: number,
  categoryId: number | null,
  sizeId: number | null,
  quantity: number,
) => ({ id, categoryId, sizeId, quantity });

describe('planProductMigration (lowest copy, never the sum)', () => {
  it('copies in two types become one shared number', () => {
    // Elite Raven Black Sweatpants 4XL: Bigboss(M)=4, Bigboss(W)=4
    const p = planProductMigration([row(1, 10, 4, 4), row(2, 11, 4, 4)]);
    expect(p.variants).toEqual([{ sizeId: 4, stock: 4 }]);
    expect(p.differing).toEqual([]);
  });

  it('copies that drifted apart take the lowest, and are reported', () => {
    // Cream Red Signature Stripped 10XL: W=6, M=3
    const p = planProductMigration([row(1, 10, 9, 6), row(2, 11, 9, 3)]);
    expect(p.variants).toEqual([{ sizeId: 9, stock: 3 }]);
    expect(p.differing).toEqual([{ sizeId: 9, copies: [6, 3], stock: 3 }]);
  });

  it('three copies (Adults M, Adults W, Winter 26) stay 5, not 15', () => {
    const p = planProductMigration([
      row(1, 1, 2, 5),
      row(2, 2, 2, 5),
      row(3, 3, 2, 5),
    ]);
    expect(p.variants).toEqual([{ sizeId: 2, stock: 5 }]);
  });

  it('duplicate rows of the same type and size count as copies', () => {
    const p = planProductMigration([row(1, 1, 2, 5), row(2, 1, 2, 7)]);
    expect(p.variants).toEqual([{ sizeId: 2, stock: 5 }]);
    expect(p.differing).toHaveLength(1);
  });

  it('size-less rows next to sized ones are listings, not stock', () => {
    // Coffee Henley: sized rows + size-less 0 rows in 8 types
    const p = planProductMigration([
      row(1, 1, 1, 5),
      row(2, 1, 2, 5),
      row(3, 5, null, 0),
      row(4, 6, null, 0),
    ]);
    expect(p.variants).toEqual([
      { sizeId: 1, stock: 5 },
      { sizeId: 2, stock: 5 },
    ]);
    expect(p.differing).toEqual([]);
  });

  it('a size-less row WITH stock next to sized ones is real stock', () => {
    const p = planProductMigration([
      row(1, 1, null, 3),
      row(2, 1, 1, 9),
      row(3, 2, null, 0), // listing only
    ]);
    expect(p.variants).toEqual([
      { sizeId: null, stock: 3 },
      { sizeId: 1, stock: 9 },
    ]);
    expect(p.differing).toEqual([]);
  });

  it('a product without sizes gets one size-less variant', () => {
    const p = planProductMigration([row(1, 1, null, 12), row(2, 2, null, 9)]);
    expect(p.variants).toEqual([{ sizeId: null, stock: 9 }]);
  });

  it('sizes only in one type (Adults S-3XL, Bigboss 4XL+) are kept as they are', () => {
    const p = planProductMigration([
      row(1, 1, 1, 5), // Adults S
      row(2, 2, 7, 3), // Bigboss 5XL
      row(3, 3, 7, 2),
    ]);
    expect(p.variants).toEqual([
      { sizeId: 1, stock: 5 },
      { sizeId: 7, stock: 2 },
    ]);
  });

  it('negative stock becomes 0; no rows means no variants', () => {
    expect(planProductMigration([row(1, 1, 1, -3)]).variants).toEqual([
      { sizeId: 1, stock: 0 },
    ]);
    expect(planProductMigration([])).toEqual({ variants: [], differing: [] });
  });

  it('sorts sizes, size-less first', () => {
    const p = planProductMigration([row(3, 1, 9, 1), row(1, 1, 2, 1)]);
    expect(p.variants.map((v) => v.sizeId)).toEqual([2, 9]);
  });
});

describe('parseCatsInfo', () => {
  it('reads the old form format', () => {
    expect(
      parseCatsInfo(JSON.stringify([10, [1, 5], [2, 0], 11, [null, 3], 12])),
    ).toEqual([
      { categoryId: 10, sizeId: 1, quantity: 5 },
      { categoryId: 10, sizeId: 2, quantity: 0 },
      { categoryId: 11, sizeId: null, quantity: 3 },
      { categoryId: 12, sizeId: null, quantity: 0 },
    ]);
  });

  it('rejects malformed input', () => {
    expect(() => parseCatsInfo('nope')).toThrow();
    expect(() => parseCatsInfo('{}')).toThrow();
    expect(() => parseCatsInfo(JSON.stringify([[1, 2]]))).toThrow();
    expect(() => parseCatsInfo(JSON.stringify([1, [1, -1]]))).toThrow();
    expect(() => parseCatsInfo(JSON.stringify([1, [1, 1.5]]))).toThrow();
    expect(() => parseCatsInfo(JSON.stringify(['x']))).toThrow();
    expect(() => parseCatsInfo(JSON.stringify([1, ['a', 1]]))).toThrow();
  });
});

describe('stockFromLegacyForm', () => {
  const e = (categoryId: number, sizeId: number | null, quantity: number) => ({
    categoryId,
    sizeId,
    quantity,
  });

  it('new product: the same number in every type is that number', () => {
    const r = stockFromLegacyForm([e(1, 1, 5), e(2, 1, 5)], null);
    expect([...r.stock]).toEqual([[1, 5]]);
    expect(r.conflicts).toEqual([]);
    expect(r.offered).toEqual([
      { categoryId: 1, sizeId: 1 },
      { categoryId: 2, sizeId: 1 },
    ]);
  });

  it('new product: different numbers per type is a conflict', () => {
    const r = stockFromLegacyForm([e(1, 1, 5), e(2, 1, 3)], null);
    expect(r.conflicts).toEqual([{ sizeId: 1, values: [3, 5] }]);
  });

  it('edit: nothing changed keeps today\'s stock', () => {
    const r = stockFromLegacyForm([e(1, 1, 4), e(2, 1, 4)], new Map([[1, 4]]));
    expect(r.stock.get(1)).toBe(4);
  });

  it('edit: one type changed wins over the untouched one', () => {
    const r = stockFromLegacyForm([e(1, 1, 9), e(2, 1, 4)], new Map([[1, 4]]));
    expect(r.stock.get(1)).toBe(9);
    expect(r.conflicts).toEqual([]);
  });

  it('edit: two types changed to different numbers is a conflict', () => {
    const r = stockFromLegacyForm([e(1, 1, 9), e(2, 1, 7)], new Map([[1, 4]]));
    expect(r.conflicts).toEqual([{ sizeId: 1, values: [7, 9] }]);
  });

  it('edit: a size new to the product follows the new-product rule', () => {
    const r = stockFromLegacyForm(
      [e(1, 1, 4), e(1, 2, 6), e(2, 2, 6)],
      new Map([[1, 4]]),
    );
    expect(r.stock.get(2)).toBe(6);
  });

  it('size-less rows with 0 next to sized ones are listings only', () => {
    const r = stockFromLegacyForm([e(1, 1, 4), e(2, null, 0)], null);
    expect([...r.stock]).toEqual([[1, 4]]);
    expect(r.offered).toContainEqual({ categoryId: 2, sizeId: null });
  });

  it('a size-less row with stock next to sized ones is stock', () => {
    const r = stockFromLegacyForm([e(1, 1, 4), e(2, null, 3)], null);
    expect([...r.stock]).toEqual([
      [null, 3],
      [1, 4],
    ]);
  });
});

describe('planVariantChanges', () => {
  const v = (over: Partial<ExistingVariant>): ExistingVariant => ({
    id: 1,
    productColorId: 1,
    sizeId: 1,
    stock: 5,
    retired: false,
    priceOverride: null,
    ...over,
  });

  it('creates missing variants', () => {
    expect(
      planVariantChanges([], [
        { productColorId: 1, sizeId: 2, stock: 3, priceOverride: 900 },
      ]),
    ).toEqual([
      { kind: 'create', productColorId: 1, sizeId: 2, stock: 3, priceOverride: 900 },
    ]);
  });

  it('no change -> no ops', () => {
    expect(
      planVariantChanges([v({})], [
        { productColorId: 1, sizeId: 1, stock: 5, priceOverride: null },
      ]),
    ).toEqual([]);
  });

  it('stock with stockBefore is applied relative (keeps an order placed meanwhile)', () => {
    expect(
      planVariantChanges([v({ stock: 4 })], [
        { productColorId: 1, sizeId: 1, stock: 8, stockBefore: 5, priceOverride: null },
      ]),
    ).toEqual([
      { kind: 'update', id: 1, stock: 3, relative: true, revive: false, priceOverride: null },
    ]);
  });

  it('absolute stock when no stockBefore', () => {
    expect(
      planVariantChanges([v({ stock: 4 })], [
        { productColorId: 1, sizeId: 1, stock: 8, priceOverride: null },
      ]),
    ).toEqual([
      { kind: 'update', id: 1, stock: 8, relative: false, revive: false, priceOverride: null },
    ]);
  });

  it('undefined stock leaves stock alone; price change still applied', () => {
    expect(
      planVariantChanges([v({})], [
        { productColorId: 1, sizeId: 1, priceOverride: 1200 },
      ]),
    ).toEqual([{ kind: 'update', id: 1, revive: false, priceOverride: 1200 }]);
  });

  it('retires unwanted variants instead of deleting them', () => {
    expect(planVariantChanges([v({})], [])).toEqual([{ kind: 'retire', id: 1 }]);
    // already retired with 0 stock: nothing to do
    expect(planVariantChanges([v({ retired: true, stock: 0 })], [])).toEqual([]);
  });

  it('revives a retired variant with absolute stock', () => {
    expect(
      planVariantChanges([v({ retired: true, stock: 0 })], [
        { productColorId: 1, sizeId: 1, stock: 6, stockBefore: 0, priceOverride: null },
      ]),
    ).toEqual([
      { kind: 'update', id: 1, stock: 6, relative: false, revive: true, priceOverride: null },
    ]);
  });

  it('refuses the same colour+size twice', () => {
    expect(() =>
      planVariantChanges([], [
        { productColorId: 1, sizeId: 1, stock: 1, priceOverride: null },
        { productColorId: 1, sizeId: 1, stock: 2, priceOverride: null },
      ]),
    ).toThrow();
  });

  it('retires duplicate rows for one key', () => {
    expect(
      planVariantChanges([v({ id: 1 }), v({ id: 2 })], [
        { productColorId: 1, sizeId: 1, stock: 5, priceOverride: null },
      ]),
    ).toEqual([{ kind: 'retire', id: 2 }]);
  });
});

describe('small helpers', () => {
  it('toStock', () => {
    expect([toStock(-1), toStock('3'), toStock(2.7), toStock(null), toStock('x')]).toEqual([
      0, 3, 2, 0, 0,
    ]);
  });
  it('basePriceOf', () => {
    expect(basePriceOf(800, null)).toBe(800);
    expect(basePriceOf(800, undefined)).toBe(800);
    expect(basePriceOf(800, 950)).toBe(950);
    expect(basePriceOf(800, 0)).toBe(0);
  });
});
