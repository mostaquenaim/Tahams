import {
  cameBackInStock,
  inStockAfterEdit,
  unitsToPutBack,
  isValidLineQuantity,
  lineLabel,
  linesPerProduct,
  normalizeSizeName,
  notEnoughStockMessage,
  totalPerStockRow,
  uniqueSortedIds,
} from './stock';

describe('stock rules', () => {
  it('normalizeSizeName: missing or blank size means "no size"', () => {
    expect(normalizeSizeName(undefined)).toBeNull();
    expect(normalizeSizeName(null)).toBeNull();
    expect(normalizeSizeName('')).toBeNull();
    expect(normalizeSizeName('  ')).toBeNull();
    expect(normalizeSizeName(' XL ')).toBe('XL');
  });

  it('isValidLineQuantity: whole numbers from 1 up', () => {
    for (const ok of [1, 10, '3']) expect(isValidLineQuantity(ok)).toBe(true);
    for (const bad of [
      0,
      '0',
      -1,
      1.5,
      'abc',
      '',
      ' ',
      null,
      undefined,
      NaN,
      true,
      false,
      [],
    ]) {
      expect(isValidLineQuantity(bad)).toBe(false);
    }
  });

  it('linesPerProduct: lines counted per product, lowest product id first', () => {
    expect(linesPerProduct([9, 2, 9, 5, 2, 9])).toEqual([
      [2, 2],
      [5, 1],
      [9, 3],
    ]);
    expect(linesPerProduct([])).toEqual([]);
  });

  it('unitsToPutBack: never more than is still out, never for old lines', () => {
    expect(unitsToPutBack(3, 0, 'all')).toBe(3);
    expect(unitsToPutBack(3, 1, 'all')).toBe(2);
    expect(unitsToPutBack(3, 3, 'all')).toBe(0);
    expect(unitsToPutBack(3, 0, 2)).toBe(2);
    expect(unitsToPutBack(3, 2, 5)).toBe(1); // capped
    expect(unitsToPutBack(3, 0, -4)).toBe(0);
    expect(unitsToPutBack(3, 0, 1.7)).toBe(1);
    // ordered before stock was recorded per line
    expect(unitsToPutBack(null, 0, 'all')).toBe(0);
    expect(unitsToPutBack(undefined, 0, 2)).toBe(0);
  });

  it('cameBackInStock: only when it had sold out', () => {
    expect(cameBackInStock(0, 2)).toBe(true);
    expect(cameBackInStock(5, 7)).toBe(false); // admin hid it with stock left
    expect(cameBackInStock(0, 0)).toBe(false);
  });

  it('inStockAfterEdit', () => {
    const e = (ticked, wasInStock, totalBefore, totalAfter) =>
      inStockAfterEdit({ ticked, wasInStock, totalBefore, totalAfter });
    expect(e(true, true, 5, 0)).toBe(false); // 0 left: always out of stock
    expect(e(true, false, 0, 4)).toBe(true);
    expect(e(false, false, 0, 4)).toBe(true); // sold out, restocked, box untouched
    expect(e(false, true, 5, 5)).toBe(false); // admin unticked it on purpose
    expect(e(false, false, 5, 8)).toBe(false); // was hidden on purpose, stays
  });

  it('uniqueSortedIds: repeated ids once, lowest first', () => {
    expect(uniqueSortedIds([7, 3, 7, '3', 1])).toEqual([1, 3, 7]);
  });

  it('totalPerStockRow: adds up lines sharing a stock row', () => {
    expect(
      totalPerStockRow([
        { stockRowId: 7, quantity: 2, label: 'a' },
        { stockRowId: 3, quantity: 1, label: 'b' },
        { stockRowId: 7, quantity: 2, label: 'a' },
      ]),
    ).toEqual([
      { stockRowId: 3, quantity: 1, label: 'b' },
      { stockRowId: 7, quantity: 4, label: 'a' },
    ]);
  });

  it('totalPerStockRow: lowest row id first, and does not mutate its input', () => {
    const input = [
      { stockRowId: 9, quantity: 1, label: 'x' },
      { stockRowId: 2, quantity: 1, label: 'y' },
      { stockRowId: 9, quantity: 1, label: 'x' },
    ];
    const copy = JSON.parse(JSON.stringify(input));
    expect(totalPerStockRow(input).map((r) => r.stockRowId)).toEqual([2, 9]);
    expect(input).toEqual(copy);
  });

  it('messages', () => {
    expect(lineLabel('Black Tee', 'S')).toBe('"Black Tee" (size S)');
    expect(lineLabel('Cap', null)).toBe('"Cap"');
    expect(notEnoughStockMessage('"Tee" (size S)', 0, 1)).toMatch(
      /just sold out/,
    );
    expect(notEnoughStockMessage('"Tee" (size S)', 2, 4)).toBe(
      'Sorry, only 2 of "Tee" (size S) left in stock, and your order has 4. Please lower the quantity in your cart.',
    );
  });
});
