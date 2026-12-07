import { parseVariantForm, sizeIdsOf, FormError } from './product-form';

const form = (over: any = {}) => ({
  types: [
    { categoryId: 10, sizeIds: [1, 2] },
    { categoryId: 11, sizeIds: [2, 3] },
  ],
  colours: [
    { colorId: 5, sizes: [{ sizeId: 1, stock: 4 }, { sizeId: 2, stock: 0 }] },
    { colorId: 6, sizes: [{ sizeId: 2, stock: 3 }, { sizeId: 3, stock: 1 }] },
  ],
  sizePrices: [{ sizeId: 3, price: 1200 }],
  ...over,
});
const bad = (over: any, msg: RegExp) => {
  expect(() => parseVariantForm(form(over))).toThrow(FormError);
  expect(() => parseVariantForm(form(over))).toThrow(msg);
};

describe('parseVariantForm', () => {
  it('reads a full form (JSON string too)', () => {
    const f = parseVariantForm(JSON.stringify(form()));
    expect(f.types).toEqual([
      { categoryId: 10, sizeIds: [1, 2] },
      { categoryId: 11, sizeIds: [2, 3] },
    ]);
    expect(f.colours[1]).toEqual({
      colorId: 6,
      sizes: [
        { sizeId: 2, stock: 3 },
        { sizeId: 3, stock: 1 },
      ],
    });
    expect([...f.sizePrices]).toEqual([[3, 1200]]);
    expect(sizeIdsOf(f).sort()).toEqual([1, 2, 3]);
  });

  it('accepts numbers sent as strings (multipart forms)', () => {
    const f = parseVariantForm(
      form({
        types: [{ categoryId: '10', sizeIds: ['1'] }],
        colours: [{ id: '7', colorId: '5', sizes: [{ sizeId: '1', stock: '2', stockBefore: '1' }] }],
        sizePrices: [{ sizeId: '1', price: '' }],
      }),
    );
    expect(f.colours).toEqual([
      { id: 7, colorId: 5, sizes: [{ sizeId: 1, stock: 2, stockBefore: 1 }] },
    ]);
    expect([...f.sizePrices]).toEqual([[1, null]]);
  });

  it('a type without sizes offers the product without a size', () => {
    const f = parseVariantForm(
      form({
        types: [{ categoryId: 10, sizeIds: [] }],
        colours: [{ colorId: null, sizes: [{ sizeId: null, stock: 9 }] }],
        sizePrices: [],
      }),
    );
    expect(f.types).toEqual([{ categoryId: 10, sizeIds: [null] }]);
    expect(f.colours[0].sizes).toEqual([{ sizeId: null, stock: 9 }]);
  });

  it('a type with no sizes next to sized colours only places the product in that category', () => {
    const f = parseVariantForm(
      form({ types: [...form().types, { categoryId: 12, sizeIds: [] }] }),
    );
    expect(f.types[2]).toEqual({ categoryId: 12, sizeIds: [null] });
    // but a product WITHOUT sizes must have a colour selling "no size"
    expect(() =>
      parseVariantForm(
        form({
          types: [{ categoryId: 10, sizeIds: [] }],
          colours: [{ colorId: 5, sizes: [{ sizeId: null, stock: 1 }] }],
          sizePrices: [],
        }),
      ),
    ).not.toThrow();
  });

  it('no types at all is allowed (not listed anywhere yet)', () => {
    expect(parseVariantForm(form({ types: [] })).types).toEqual([]);
  });

  it('refuses malformed input', () => {
    expect(() => parseVariantForm('{nope')).toThrow(/could not be read/);
    expect(() => parseVariantForm(null)).toThrow(/missing/);
    expect(() => parseVariantForm([])).toThrow(/missing/);
    bad({ types: 'x' }, /types are missing/);
    bad({ types: [{ categoryId: 'x', sizeIds: [] }] }, /product type is not valid/);
    bad({ types: [{ categoryId: 0, sizeIds: [] }] }, /product type is not valid/);
    bad({ colours: [] }, /at least one colour/);
    bad({ colours: [{ colorId: 5, sizes: [] }] }, /at least one size/);
    bad(
      { colours: [{ colorId: 5, sizes: [{ sizeId: 1, stock: -1 }] }] },
      /whole number, 0 or more/,
    );
    bad(
      { colours: [{ colorId: 5, sizes: [{ sizeId: 1, stock: 1.5 }] }] },
      /whole number/,
    );
    bad({ colours: [{ colorId: 5, sizes: [{ sizeId: 'S', stock: 1 }] }] }, /size is not valid/);
  });

  it('refuses duplicates', () => {
    bad(
      { types: [{ categoryId: 10, sizeIds: [1] }, { categoryId: 10, sizeIds: [2] }] },
      /type is listed twice/,
    );
    bad({ types: [{ categoryId: 10, sizeIds: [1, 1] }] }, /lists a size twice/);
    bad(
      {
        colours: [
          { colorId: 5, sizes: [{ sizeId: 1, stock: 1 }] },
          { colorId: 5, sizes: [{ sizeId: 2, stock: 1 }] },
        ],
      },
      /colour is listed twice/,
    );
    bad(
      {
        colours: [
          { id: 3, colorId: 5, sizes: [{ sizeId: 1, stock: 1 }] },
          { id: 3, colorId: 6, sizes: [{ sizeId: 2, stock: 1 }] },
        ],
      },
      /colour is listed twice/,
    );
    bad(
      { colours: [{ colorId: 5, sizes: [{ sizeId: 1, stock: 1 }, { sizeId: 1, stock: 2 }] }] },
      /same size twice/,
    );
    bad(
      { sizePrices: [{ sizeId: 1, price: 900 }, { sizeId: 1, price: 950 }] },
      /two prices/,
    );
  });

  it('"no colour" only as the only colour', () => {
    bad(
      {
        colours: [
          { colorId: null, sizes: [{ sizeId: 1, stock: 1 }] },
          { colorId: 5, sizes: [{ sizeId: 2, stock: 1 }, { sizeId: 3, stock: 1 }] },
        ],
      },
      /Pick a colour/,
    );
  });

  it('listed sizes and colour sizes must match', () => {
    // type offers 3, no colour has it
    bad(
      {
        colours: [{ colorId: 5, sizes: [{ sizeId: 1, stock: 1 }, { sizeId: 2, stock: 1 }] }],
        sizePrices: [],
      },
      /offers size \{size\}#3, but no colour has it/,
    );
    // colour has 4, no type offers it
    bad(
      {
        colours: [
          {
            colorId: 5,
            sizes: [1, 2, 3, 4].map((sizeId) => ({ sizeId, stock: 1 })),
          },
        ],
      },
      /colour has size \{size\}#4, but no product type offers it/,
    );
  });

  it('prices: positive whole numbers, only for sizes in use; empty = normal price', () => {
    bad({ sizePrices: [{ sizeId: 1, price: 0 }] }, /at least 1/);
    bad({ sizePrices: [{ sizeId: 1, price: -5 }] }, /whole number/);
    bad({ sizePrices: [{ sizeId: 9, price: 500 }] }, /no colour has/);
    expect([...parseVariantForm(form({ sizePrices: [{ sizeId: 1, price: null }] })).sizePrices]).toEqual([
      [1, null],
    ]);
  });
});
