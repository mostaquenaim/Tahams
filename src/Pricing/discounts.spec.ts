import {
  DiscountInputError,
  bestDiscount,
  discountStatus,
  isLive,
  nextDiscountChange,
  parseDiscountInput,
  withBestDiscount,
} from './discounts';
import { chargedUnitPriceOf } from 'src/Admin/order-totals';

// Bangladesh time, as the admin enters it
const T = (s: string) => Date.parse(`2026-12-${s}+06:00`);
const START = '2026-12-10T10:00:00+06:00';
const END = '2026-12-12T00:00:00+06:00';

describe('isLive: the window', () => {
  const w = { percent: 10, startsAt: START, endsAt: END };
  it('starts exactly at the start and stops exactly at the end', () => {
    expect(isLive(w, T('10T09:59:59.999')) ).toBe(false);
    expect(isLive(w, T('10T10:00:00'))).toBe(true);
    expect(isLive(w, T('11T23:59:59.999'))).toBe(true);
    expect(isLive(w, T('12T00:00:00'))).toBe(false);
  });
  it('open ends: no start = already on, no end = never stops', () => {
    expect(isLive({ percent: 5, startsAt: null, endsAt: END }, 0)).toBe(true);
    expect(isLive({ percent: 5, startsAt: START, endsAt: null }, T('31T00:00:00'))).toBe(true);
    expect(isLive({ percent: 5, startsAt: null, endsAt: null }, 0)).toBe(true);
  });
  it('0% is never live', () => {
    expect(isLive({ percent: 0, startsAt: null, endsAt: null }, 0)).toBe(false);
  });
  it('same instant written in UTC or Bangladesh time', () => {
    const utc = { percent: 5, startsAt: '2026-12-10T04:00:00.000Z', endsAt: null };
    expect(isLive(utc, T('10T10:00:00'))).toBe(true);
    expect(isLive(utc, T('10T09:59:59'))).toBe(false);
  });
});

describe('bestDiscount: the highest live one, never two added', () => {
  const product = {
    discountPercentage: 12,
    discountStartsAt: null,
    discountEndsAt: null,
    typeDiscounts: [
      { typeId: 7, percent: 10, startsAt: null, endsAt: null },
      { typeId: 8, percent: 30, startsAt: START, endsAt: END },
    ],
  };
  it('the user\'s example: type 30% live beats product 12% and type 10%', () => {
    expect(bestDiscount(product, T('11T12:00:00'))).toEqual({
      percent: 30, source: 'type', typeId: 8, endsAt: Date.parse(END),
    });
  });
  it('before / after the 30% window: the product\'s 12% (not 12 + 10)', () => {
    for (const now of [T('10T09:00:00'), T('12T00:00:00')]) {
      expect(bestDiscount(product, now)).toMatchObject({ percent: 12, source: 'product' });
    }
  });
  it('the product wins a tie', () => {
    const p = { discountPercentage: 10, typeDiscounts: [{ typeId: 1, percent: 10, startsAt: null, endsAt: null }] };
    expect(bestDiscount(p, 0)).toMatchObject({ percent: 10, source: 'product' });
  });
  it('the product\'s own ended discount does not count', () => {
    const p = {
      discountPercentage: 50, discountStartsAt: null, discountEndsAt: START,
      typeDiscounts: [{ typeId: 1, percent: 10, startsAt: null, endsAt: null }],
    };
    expect(bestDiscount(p, T('11T00:00:00'))).toMatchObject({ percent: 10, source: 'type', typeId: 1 });
  });
  it('nothing: 0, no source; missing / bad data is no discount', () => {
    expect(bestDiscount({}, 0)).toEqual({ percent: 0, source: null, typeId: null, endsAt: null });
    expect(bestDiscount({ discountPercentage: null, typeDiscounts: null }, 0).percent).toBe(0);
    expect(bestDiscount({ typeDiscounts: [{ typeId: 1, percent: 150, startsAt: 'x', endsAt: null }] } as any, 0).percent).toBe(100);
  });
  it('withBestDiscount feeds the price formula', () => {
    const now = T('11T12:00:00');
    const unit = chargedUnitPriceOf({ ...withBestDiscount({ ...product, sellingPrice: 1000, vatPercentage: 0 }, now) });
    expect(unit).toBe(700);
  });
});

describe('nextDiscountChange', () => {
  it('the next start or end after now, so pages re-draw prices then', () => {
    const p = { discountPercentage: 5, discountEndsAt: END, typeDiscounts: [{ typeId: 1, percent: 9, startsAt: START, endsAt: null }] };
    expect(nextDiscountChange(p, T('09T00:00:00'))).toBe(Date.parse(START));
    expect(nextDiscountChange(p, T('10T10:00:00'))).toBe(Date.parse(END));
    expect(nextDiscountChange(p, T('12T00:00:00'))).toBeNull();
  });
});

describe('parseDiscountInput: what an admin may save', () => {
  const now = T('09T12:00:00');
  const ok = (input, prev?) => parseDiscountInput(input, now, prev);
  const bad = (input, msg: RegExp, prev?) => {
    expect(() => parseDiscountInput(input, now, prev)).toThrow(DiscountInputError);
    expect(() => parseDiscountInput(input, now, prev)).toThrow(msg);
  };
  it('a whole percent with a Bangladesh-time window', () => {
    expect(ok({ percent: '15', startsAt: START, endsAt: END })).toEqual({
      percent: 15, startsAt: new Date(START), endsAt: new Date(END),
    });
    expect(ok({ percent: 15 })).toEqual({ percent: 15, startsAt: null, endsAt: null });
  });
  it('0 (or empty) clears the dates', () => {
    expect(ok({ percent: 0, startsAt: START, endsAt: END })).toEqual({ percent: 0, startsAt: null, endsAt: null });
    expect(ok({ percent: '' })).toEqual({ percent: 0, startsAt: null, endsAt: null });
  });
  it('refuses decimals, negatives, over 100 and text', () => {
    for (const p of [12.5, -1, 101, 'ten', '1e1x']) bad({ percent: p }, /whole number/);
  });
  it('refuses seconds (pages redraw prices on whole minutes)', () => {
    bad({ percent: 5, startsAt: '2026-12-10T10:00:30+06:00' }, /whole minute/);
    bad({ percent: 5, endsAt: '2026-12-12T00:00:00.500+06:00' }, /whole minute/);
    expect(ok({ percent: 5, startsAt: '2026-12-10T10:00:00.000+06:00' }).startsAt).toEqual(new Date(START));
  });
  it('refuses a time without a time zone (the server would guess)', () => {
    bad({ percent: 5, startsAt: '2026-12-10T10:00' }, /time zone/);
    bad({ percent: 5, endsAt: 12345 }, /time zone/);
  });
  it('refuses an end not after the start, and an end already over', () => {
    bad({ percent: 5, startsAt: END, endsAt: START }, /end after it starts/);
    bad({ percent: 5, startsAt: START, endsAt: START }, /end after it starts/);
    bad({ percent: 5, endsAt: '2026-12-01T00:00:00+06:00' }, /already passed/);
  });
  it('but re-saving a product whose sale ended keeps that end', () => {
    const ended = '2026-12-01T00:00:00+06:00';
    expect(ok({ percent: 5, endsAt: ended }, { endsAt: new Date(ended) }).endsAt).toEqual(new Date(ended));
  });
  it('a stored date with seconds (older data) can be re-saved unchanged, not newly entered', () => {
    const odd = '2026-12-20T10:00:30.000Z';
    expect(ok({ percent: 5, startsAt: odd }, { startsAt: new Date(odd) }).startsAt).toEqual(new Date(odd));
    bad({ percent: 5, startsAt: odd }, /whole minute/, { startsAt: new Date('2026-12-20T10:00:00Z') });
  });
});

describe('discountStatus', () => {
  it('labels for the admin', () => {
    const w = { percent: 10, startsAt: START, endsAt: END };
    expect(discountStatus(w, T('09T00:00:00'))).toBe('scheduled');
    expect(discountStatus(w, T('11T00:00:00'))).toBe('live');
    expect(discountStatus(w, T('12T00:00:00'))).toBe('ended');
    expect(discountStatus({ percent: 0, startsAt: null, endsAt: null }, 0)).toBe('none');
  });
});
