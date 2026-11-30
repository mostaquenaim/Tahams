import {
  isNoop,
  planVariantSync,
  ProductSnapshot,
  variantKey,
} from './variant-sync.plan';

const snap = (over: Partial<ProductSnapshot> = {}): ProductSnapshot => ({
  productId: 1,
  colorId: 7,
  pscs: [],
  productColors: [],
  variants: [],
  ...over,
});

describe('planVariantSync', () => {
  it('first sync: creates the colour and one variant per stock row', () => {
    const plan = planVariantSync(
      snap({
        pscs: [
          { id: 10, categoryId: 3, sizeId: 1, quantity: 5 },
          { id: 11, categoryId: 3, sizeId: 2, quantity: 0 },
        ],
      }),
    );
    expect(plan.colorOps).toEqual([{ kind: 'createColor', colorId: 7 }]);
    expect(plan.variantOps).toEqual([
      {
        kind: 'createVariant',
        productColorId: undefined,
        categoryId: 3,
        sizeId: 1,
        stock: 5,
      },
      {
        kind: 'createVariant',
        productColorId: undefined,
        categoryId: 3,
        sizeId: 2,
        stock: 0,
      },
    ]);
    expect(plan.duplicatePscKeys).toEqual([]);
  });

  it('product without a colour still gets a colour row (NULL colour)', () => {
    const plan = planVariantSync(snap({ colorId: null }));
    expect(plan.colorOps).toEqual([{ kind: 'createColor', colorId: null }]);
    expect(plan.variantOps).toEqual([]);
  });

  it('product with no stock rows: colour only, no variants', () => {
    const plan = planVariantSync(snap());
    expect(plan.variantOps).toEqual([]);
  });

  it('is a no-op when everything already matches', () => {
    const plan = planVariantSync(
      snap({
        pscs: [{ id: 10, categoryId: 3, sizeId: 1, quantity: 5 }],
        productColors: [{ id: 100, colorId: 7 }],
        variants: [
          { id: 500, productColorId: 100, categoryId: 3, sizeId: 1, stock: 5 },
        ],
      }),
    );
    expect(isNoop(plan)).toBe(true);
  });

  it('stock change updates the same variant (id stays stable)', () => {
    const plan = planVariantSync(
      snap({
        pscs: [{ id: 99, categoryId: 3, sizeId: 1, quantity: 2 }],
        productColors: [{ id: 100, colorId: 7 }],
        variants: [
          { id: 500, productColorId: 100, categoryId: 3, sizeId: 1, stock: 5 },
        ],
      }),
    );
    expect(plan.colorOps).toEqual([]);
    expect(plan.variantOps).toEqual([
      { kind: 'updateStock', variantId: 500, stock: 2 },
    ]);
  });

  it('product edit recreating psc rows with new ids keeps variant ids', () => {
    // updateProduct() deletes and re-inserts every psc row: new psc ids,
    // same (category, size) keys -> nothing to do.
    const plan = planVariantSync(
      snap({
        pscs: [
          { id: 901, categoryId: 3, sizeId: 1, quantity: 5 },
          { id: 902, categoryId: 3, sizeId: 2, quantity: 4 },
        ],
        productColors: [{ id: 100, colorId: 7 }],
        variants: [
          { id: 500, productColorId: 100, categoryId: 3, sizeId: 1, stock: 5 },
          { id: 501, productColorId: 100, categoryId: 3, sizeId: 2, stock: 4 },
        ],
      }),
    );
    expect(isNoop(plan)).toBe(true);
  });

  it('removed size: its variant is deleted; added size: created', () => {
    const plan = planVariantSync(
      snap({
        pscs: [{ id: 10, categoryId: 3, sizeId: 2, quantity: 1 }],
        productColors: [{ id: 100, colorId: 7 }],
        variants: [
          { id: 500, productColorId: 100, categoryId: 3, sizeId: 1, stock: 5 },
        ],
      }),
    );
    expect(plan.variantOps).toEqual([
      { kind: 'deleteVariant', variantId: 500 },
      {
        kind: 'createVariant',
        productColorId: 100,
        categoryId: 3,
        sizeId: 2,
        stock: 1,
      },
    ]);
  });

  it('colour changed on the product: updates the colour row in place', () => {
    const plan = planVariantSync(
      snap({
        colorId: 8,
        productColors: [{ id: 100, colorId: 7 }],
      }),
    );
    expect(plan.colorOps).toEqual([
      { kind: 'updateColor', productColorId: 100, colorId: 8 },
    ]);
  });

  it('same size in two categories (Men / Women) = two variants', () => {
    const plan = planVariantSync(
      snap({
        pscs: [
          { id: 10, categoryId: 3, sizeId: 1, quantity: 5 },
          { id: 11, categoryId: 4, sizeId: 1, quantity: 2 },
        ],
        productColors: [{ id: 100, colorId: 7 }],
      }),
    );
    expect(plan.variantOps).toHaveLength(2);
    expect(plan.variantOps.map((o: any) => o.categoryId)).toEqual([3, 4]);
  });

  it('category row without a size (NULL size) is mirrored too', () => {
    const plan = planVariantSync(
      snap({
        pscs: [{ id: 10, categoryId: 3, sizeId: null, quantity: 0 }],
        productColors: [{ id: 100, colorId: 7 }],
        variants: [],
      }),
    );
    expect(plan.variantOps).toEqual([
      {
        kind: 'createVariant',
        productColorId: 100,
        categoryId: 3,
        sizeId: null,
        stock: 0,
      },
    ]);
    // ...and recognised as the same key on the next run (NULL matches NULL).
    const again = planVariantSync(
      snap({
        pscs: [{ id: 10, categoryId: 3, sizeId: null, quantity: 0 }],
        productColors: [{ id: 100, colorId: 7 }],
        variants: [
          {
            id: 500,
            productColorId: 100,
            categoryId: 3,
            sizeId: null,
            stock: 0,
          },
        ],
      }),
    );
    expect(isNoop(again)).toBe(true);
  });

  it('duplicate psc keys: lowest psc id wins, duplicates reported', () => {
    const plan = planVariantSync(
      snap({
        pscs: [
          { id: 20, categoryId: 3, sizeId: 1, quantity: 9 },
          { id: 12, categoryId: 3, sizeId: 1, quantity: 4 },
        ],
        productColors: [{ id: 100, colorId: 7 }],
      }),
    );
    expect(plan.variantOps).toEqual([
      {
        kind: 'createVariant',
        productColorId: 100,
        categoryId: 3,
        sizeId: 1,
        stock: 4,
      },
    ]);
    expect(plan.duplicatePscKeys).toEqual([variantKey(3, 1)]);
  });

  it('duplicate variants for one key: keeps the lowest id', () => {
    const plan = planVariantSync(
      snap({
        pscs: [{ id: 10, categoryId: 3, sizeId: null, quantity: 1 }],
        productColors: [{ id: 100, colorId: 7 }],
        variants: [
          {
            id: 502,
            productColorId: 100,
            categoryId: 3,
            sizeId: null,
            stock: 1,
          },
          {
            id: 501,
            productColorId: 100,
            categoryId: 3,
            sizeId: null,
            stock: 1,
          },
        ],
      }),
    );
    expect(plan.variantOps).toEqual([
      { kind: 'deleteVariant', variantId: 502 },
    ]);
  });

  it('extra colour rows (drift): deleted with their variants, lowest id kept', () => {
    const plan = planVariantSync(
      snap({
        pscs: [{ id: 10, categoryId: 3, sizeId: 1, quantity: 1 }],
        productColors: [
          { id: 101, colorId: 9 },
          { id: 100, colorId: 7 },
        ],
        variants: [
          { id: 500, productColorId: 100, categoryId: 3, sizeId: 1, stock: 1 },
          { id: 600, productColorId: 101, categoryId: 3, sizeId: 1, stock: 1 },
        ],
      }),
    );
    expect(plan.colorOps).toEqual([
      { kind: 'deleteColor', productColorId: 101 },
    ]);
    expect(plan.variantOps).toEqual([
      { kind: 'deleteVariant', variantId: 600 },
    ]);
  });

  it('coerces non-numeric / fractional quantities like the DB would', () => {
    const plan = planVariantSync(
      snap({
        pscs: [
          { id: 10, categoryId: 3, sizeId: 1, quantity: '7' as any },
          { id: 11, categoryId: 3, sizeId: 2, quantity: null as any },
        ],
        productColors: [{ id: 100, colorId: 7 }],
      }),
    );
    expect(plan.variantOps.map((o: any) => o.stock)).toEqual([7, 0]);
  });

  it('never emits price or sku changes', () => {
    const plan = planVariantSync(
      snap({
        pscs: [{ id: 10, categoryId: 3, sizeId: 1, quantity: 3 }],
        productColors: [{ id: 100, colorId: 7 }],
        variants: [
          { id: 500, productColorId: 100, categoryId: 3, sizeId: 1, stock: 1 },
        ],
      }),
    );
    for (const op of plan.variantOps) {
      expect(Object.keys(op)).not.toContain('priceOverride');
      expect(Object.keys(op)).not.toContain('sku');
    }
  });
});
