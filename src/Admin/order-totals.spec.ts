import {
  chargedUnitPriceOf,
  hasShipped,
  lineTotalFor,
  snapshotForOldLine,
  unitPriceOf,
} from './order-totals';

describe('chargedUnitPriceOf', () => {
  it('rounds one unit up to whole taka (audit #3: ৳390.72 is ৳391 everywhere)', () => {
    expect(
      chargedUnitPriceOf({ sellingPrice: 444, discountPercentage: 12, vatPercentage: 0 }),
    ).toBe(391);
    expect(
      chargedUnitPriceOf({ sellingPrice: 999, discountPercentage: 10, vatPercentage: 5 }),
    ).toBe(950);
  });

  it('a whole price stays as it is, float noise included', () => {
    expect(
      chargedUnitPriceOf({ sellingPrice: 1000, discountPercentage: 5, vatPercentage: 0 }),
    ).toBe(950);
    expect(
      chargedUnitPriceOf({ sellingPrice: 1170, discountPercentage: 7, vatPercentage: 0 }),
    ).toBe(1089); // 1088.1
    // 0.1 + 0.2 style float noise must not add a taka: whenever the exact
    // price is whole, the unit is exactly that
    for (let price = 100; price <= 3000; price += 7) {
      for (const d of [0, 5, 10, 15, 20, 25, 30, 50]) {
        const exact = (price * (100 - d)) / 100;
        const unit = chargedUnitPriceOf({
          sellingPrice: price,
          discountPercentage: d,
          vatPercentage: 0,
        });
        expect(Number.isInteger(unit)).toBe(true);
        expect(unit).toBeGreaterThanOrEqual(exact - 1e-6);
        expect(unit - exact).toBeLessThan(1);
      }
    }
  });

  it('new lines priced from it: unit x quantity, and returns take off whole units', () => {
    const unit = chargedUnitPriceOf({
      sellingPrice: 444,
      discountPercentage: 12,
      vatPercentage: 0,
    });
    const p = { orderedQuantity: 10, orderedTotalPrice: unit * 10, unitPrice: unit };
    expect(p.orderedTotalPrice).toBe(3910);
    expect(lineTotalFor(p, 7)).toBe(391 * 7);
  });
});

describe('unitPriceOf', () => {
  it('is price - discount + vat, unrounded, the same maths as checkout', () => {
    const p = { sellingPrice: 999, discountPercentage: 10, vatPercentage: 5 };
    const checkout =
      p.sellingPrice -
      (p.sellingPrice * p.discountPercentage) / 100 +
      (p.sellingPrice * p.vatPercentage) / 100;
    expect(unitPriceOf(p)).toBe(checkout);
    expect(unitPriceOf(p)).toBeCloseTo(949.05, 10);
  });
});

describe('lineTotalFor', () => {
  const line = (unitPrice: number | null, ordered = 3, total?: number) => ({
    orderedQuantity: ordered,
    orderedTotalPrice: total ?? Math.ceil((unitPrice ?? 0) * ordered),
    unitPrice,
  });

  it('nothing left is 0, even with no saved original', () => {
    expect(lineTotalFor(line(949.05), 0)).toBe(0);
    expect(
      lineTotalFor(
        { orderedQuantity: null, orderedTotalPrice: null, unitPrice: null },
        0,
      ),
    ).toBe(0);
  });

  it('everything still there is exactly the original total', () => {
    expect(lineTotalFor(line(949.05), 3)).toBe(2848);
    // even if unitPrice x qty would round differently
    expect(lineTotalFor(line(0.1, 3, 1), 3)).toBe(1);
  });

  it('uses the saved unit price, rounded up like checkout', () => {
    // 949.05 x 3 = 2847.15 -> 2848; x 2 = 1898.1 -> 1899; x 1 -> 950
    expect(lineTotalFor(line(949.05), 2)).toBe(1899);
    expect(lineTotalFor(line(949.05), 1)).toBe(950);
  });

  it('a whole-taka unit price has no rounding', () => {
    expect(lineTotalFor(line(1000, 3), 2)).toBe(2000);
  });

  it('older lines (no unit price) share the total out per unit in whole numbers', () => {
    expect(lineTotalFor(line(null, 3, 1000), 1)).toBe(334);
    expect(lineTotalFor(line(null, 3, 1000), 2)).toBe(667);
    expect(lineTotalFor(line(null, 4, 1000), 2)).toBe(500);
  });

  it('never more than the original, never negative', () => {
    expect(lineTotalFor(line(500, 2, 900), 1)).toBe(500);
    expect(lineTotalFor(line(2000, 2, 900), 1)).toBe(900);
    expect(lineTotalFor(line(-5, 3, 30), 1)).toBe(10); // bad unit price: per-unit share
    expect(lineTotalFor(line(949.05), 5)).toBe(2848);
  });

  it('no saved original (and something left): cannot price', () => {
    expect(
      lineTotalFor(
        { orderedQuantity: null, orderedTotalPrice: 1000, unitPrice: 10 },
        1,
      ),
    ).toBeNull();
    expect(
      lineTotalFor(
        { orderedQuantity: 0, orderedTotalPrice: 1000, unitPrice: null },
        1,
      ),
    ).toBeNull();
  });

  it('fractional/garbage remaining is floored', () => {
    expect(lineTotalFor(line(1000, 3), 1.9)).toBe(1000);
    expect(lineTotalFor(line(1000, 3), NaN)).toBe(0);
  });
});

describe('snapshotForOldLine', () => {
  it('takes the line as it is when the old code never changed it', () => {
    expect(snapshotForOldLine({ Quantity: 3, totalPrice: 2848 }, 0)).toEqual({
      orderedQuantity: 3,
      orderedTotalPrice: 2848,
      unitPrice: null,
    });
  });

  it('refuses after an old-code approval (quantity no longer matches total)', () => {
    expect(snapshotForOldLine({ Quantity: 2, totalPrice: 2848 }, 1)).toBeNull();
  });

  it('refuses nonsense lines', () => {
    expect(snapshotForOldLine({ Quantity: 0, totalPrice: 0 }, 0)).toBeNull();
    expect(snapshotForOldLine({ Quantity: 1.5, totalPrice: 10 }, 0)).toBeNull();
    expect(snapshotForOldLine({ Quantity: 2, totalPrice: -1 }, 0)).toBeNull();
  });
});

describe('hasShipped', () => {
  it('not shipped while only placed/processed/cancelled', () => {
    expect(hasShipped({})).toBe(false);
    expect(
      hasShipped({ droppedOffDate: null, outDate: null, courierInfoId: null }),
    ).toBe(false);
  });

  it('shipped once dropped off, out, delivered, returned or booked with the courier', () => {
    for (const k of [
      'droppedOffDate',
      'outDate',
      'deliveredDate',
      'returnDate',
    ]) {
      expect(hasShipped({ [k]: new Date() })).toBe(true);
    }
    expect(hasShipped({ courierInfoId: 7 })).toBe(true);
    expect(hasShipped({ courierInfo: { id: 7 } })).toBe(true);
  });
});
