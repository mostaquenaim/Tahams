import { BadRequestException } from '@nestjs/common';
import {
  addDays,
  bdNowWallClock,
  bdToday,
  bucketKeys,
  bucketOf,
  bucketSql,
  dateToMs,
  defaultGroupBy,
  fillBuckets,
  isGuestEmail,
  likePattern,
  maskPhone,
  MAX_EXPORT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  normalizeStatus,
  orderStateOf,
  orderStateSql,
  orderTimeOffsetMinutes,
  orderTimeSql,
  parseIntParam,
  parsePaging,
  parseRange,
  phoneKey,
  pickOne,
  ratio,
  weekStartOf,
} from './report-range';

// 2026-12-12 18:30 UTC = 2026-12-13 00:30 in Bangladesh
const JUST_AFTER_BD_MIDNIGHT = Date.UTC(2026, 11, 12, 18, 30);
// 2026-12-12 17:59 UTC = 2026-12-12 23:59 in Bangladesh
const JUST_BEFORE_BD_MIDNIGHT = Date.UTC(2026, 11, 12, 17, 59);

const expect400 = (fn: () => unknown, text?: RegExp) => {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(BadRequestException);
  if (text) expect(String((err as any).message)).toMatch(text);
};

describe('dates', () => {
  it('accepts real dates only', () => {
    expect(dateToMs('2026-12-31')).toBe(Date.UTC(2026, 11, 31));
    expect(dateToMs('2028-02-29')).toBe(Date.UTC(2028, 1, 29));
    for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '26-1-1', '2026/01/01', '', null, undefined, '1999-12-31', '2101-01-01', '2026-01-01T00:00']) {
      expect(dateToMs(bad)).toBeNull();
    }
  });

  it('adds days across months and leap years', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it("today is Bangladesh's date, not UTC's", () => {
    expect(bdToday(JUST_BEFORE_BD_MIDNIGHT)).toBe('2026-12-12');
    expect(bdToday(JUST_AFTER_BD_MIDNIGHT)).toBe('2026-12-13');
    expect(bdNowWallClock(JUST_AFTER_BD_MIDNIGHT)).toBe('2026-12-13 00:30:00');
  });
});

describe('parseRange', () => {
  it('includes the end day: [from 00:00, to+1 00:00)', () => {
    const r = parseRange({ from: '2026-12-01', to: '2026-12-31' });
    expect(r).toEqual({
      from: '2026-12-01',
      to: '2026-12-31',
      fromStart: '2026-12-01 00:00:00',
      toEnd: '2027-01-01 00:00:00',
      days: 31,
      groupBy: 'day',
    });
  });

  it('one day is a valid range', () => {
    const r = parseRange({ from: '2026-12-12', to: '2026-12-12' });
    expect(r.days).toBe(1);
    expect(r.toEnd).toBe('2026-12-13 00:00:00');
  });

  it('defaults to the last 30 Bangladesh days', () => {
    const r = parseRange({}, JUST_AFTER_BD_MIDNIGHT);
    expect(r.to).toBe('2026-12-13');
    expect(r.from).toBe('2026-11-14');
    expect(r.days).toBe(30);
  });

  it('refuses half a range, bad dates and reversed ranges', () => {
    expect400(() => parseRange({ from: '2026-12-01' }), /both/);
    expect400(() => parseRange({ to: '2026-12-01' }), /both/);
    expect400(() => parseRange({ from: '2026-02-30', to: '2026-03-01' }), /real date/);
    expect400(() => parseRange({ from: ['2026-01-01'], to: '2026-03-01' }));
    expect400(() => parseRange({ from: "2026-01-01' OR 1=1 --", to: '2026-03-01' }));
    expect400(() => parseRange({ from: '2026-12-02', to: '2026-12-01' }), /on or before/);
  });

  it('allows two years, refuses more', () => {
    expect(parseRange({ from: '2025-01-01', to: '2026-12-31' }).days).toBe(730);
    expect(parseRange({ from: '2027-01-01', to: '2028-12-31' }).days).toBe(731); // leap year
    expect400(() => parseRange({ from: '2025-01-01', to: '2027-01-02' }), /at most/);
  });

  it('groupBy: chosen, defaulted by length, or refused', () => {
    expect(parseRange({ from: '2026-01-01', to: '2026-12-31', groupBy: 'month' }).groupBy).toBe('month');
    expect(defaultGroupBy(92)).toBe('day');
    expect(defaultGroupBy(93)).toBe('week');
    expect(defaultGroupBy(366)).toBe('week');
    expect(defaultGroupBy(367)).toBe('month');
    expect400(() => parseRange({ from: '2026-01-01', to: '2026-01-02', groupBy: 'year' }), /groupBy/);
  });
});

describe('buckets', () => {
  it('weeks start on Saturday', () => {
    expect(weekStartOf('2026-12-12')).toBe('2026-12-12'); // Saturday
    expect(weekStartOf('2026-12-13')).toBe('2026-12-12'); // Sunday
    expect(weekStartOf('2026-12-18')).toBe('2026-12-12'); // Friday
    expect(weekStartOf('2026-12-19')).toBe('2026-12-19'); // next Saturday
    expect(weekStartOf('2027-01-01')).toBe('2026-12-26'); // across the year
  });

  it('bucketOf day / week / month', () => {
    expect(bucketOf('2026-12-15', 'day')).toBe('2026-12-15');
    expect(bucketOf('2026-12-15', 'week')).toBe('2026-12-12');
    expect(bucketOf('2026-12-15', 'month')).toBe('2026-12');
  });

  it('lists every bucket the range touches, in order', () => {
    expect(bucketKeys({ from: '2026-12-30', to: '2027-01-02', groupBy: 'day' })).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);
    // Wed 2026-12-09 .. Mon 2026-12-21: weeks of Sat 12-05, 12-12, 12-19
    expect(bucketKeys({ from: '2026-12-09', to: '2026-12-21', groupBy: 'week' })).toEqual([
      '2026-12-05',
      '2026-12-12',
      '2026-12-19',
    ]);
    expect(bucketKeys({ from: '2026-11-30', to: '2027-02-01', groupBy: 'month' })).toEqual([
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
  });

  it('fills empty buckets with zero rows', () => {
    const rows = [{ bucket: '2026-12-02', orders: 3 }];
    expect(
      fillBuckets(['2026-12-01', '2026-12-02', '2026-12-03'], rows, (bucket) => ({ bucket, orders: 0 })),
    ).toEqual([
      { bucket: '2026-12-01', orders: 0 },
      { bucket: '2026-12-02', orders: 3 },
      { bucket: '2026-12-03', orders: 0 },
    ]);
  });

  it('SQL buckets use the same Saturday rule', () => {
    expect(bucketSql('x', 'week')).toContain("date_trunc('week', x + interval '2 days') - interval '2 days'");
    expect(bucketSql('x', 'day')).toBe("to_char(x, 'YYYY-MM-DD')");
    expect(bucketSql('x', 'month')).toBe("to_char(x, 'YYYY-MM')");
    expect(() => bucketSql('x', 'year' as any)).toThrow();
  });
});

describe('order time offset (from the server clock, no setting)', () => {
  it('is 0 on a Dhaka server and 6 hours on a UTC server', () => {
    expect(orderTimeOffsetMinutes(-360)).toBe(0); // Asia/Dhaka
    expect(orderTimeOffsetMinutes(0)).toBe(360); // UTC (the live server)
    expect(orderTimeOffsetMinutes(-330)).toBe(30); // India, half-hour zone
    expect(() => orderTimeOffsetMinutes(NaN)).toThrow();
    expect(() => orderTimeOffsetMinutes(1.5)).toThrow();
  });

  it('defaults to this machine\'s clock', () => {
    expect(orderTimeOffsetMinutes()).toBe(360 + new Date().getTimezoneOffset());
  });

  it('wraps a column only when there is an offset', () => {
    expect(orderTimeSql('h."BuyingDate"', 0)).toBe('h."BuyingDate"');
    expect(orderTimeSql('h."BuyingDate"', 360)).toBe(`(h."BuyingDate" + interval '360 minutes')`);
    expect(() => orderTimeSql('h."BuyingDate"; drop', 0)).toThrow();
    expect(() => orderTimeSql('h."BuyingDate"', 0.5)).toThrow();
  });
});

describe('order state', () => {
  it('normalizes status names like the rest of the app', () => {
    expect(normalizeStatus('  Product_Returned ')).toBe('product returned');
    expect(normalizeStatus('Ready-to--Ship')).toBe('ready to ship');
    expect(normalizeStatus(null)).toBe('');
  });

  it('cancelled / returned by name (all spellings) or by date', () => {
    expect(orderStateOf({ statusName: 'Cancelled' })).toBe('cancelled');
    expect(orderStateOf({ statusName: 'canceled' })).toBe('cancelled');
    expect(orderStateOf({ statusName: 'Returned' })).toBe('returned');
    expect(orderStateOf({ statusName: 'Product Returned' })).toBe('returned');
    expect(orderStateOf({ statusName: 'Pending', cancelDate: new Date() })).toBe('cancelled');
    expect(orderStateOf({ statusName: null, returnDate: '2026-01-01' })).toBe('returned');
    for (const s of ['Pending', 'Processing', 'Ready to Ship', 'Dropped Off', 'Out for Delivery', 'Delivered', null]) {
      expect(orderStateOf({ statusName: s })).toBe('active');
    }
  });

  it('SQL version lists the same names', () => {
    const sql = orderStateSql();
    for (const n of ['cancelled', 'canceled', 'returned', 'product returned']) expect(sql).toContain(`'${n}'`);
    expect(sql).toContain('"cancelDate" IS NOT NULL');
  });
});

describe('customers', () => {
  it('spots guest emails, old and new', () => {
    expect(isGuestEmail('guest-3f2a9c1e-1111-4abc-9def-0123456789ab@tahamsbd.com')).toBe(true);
    expect(isGuestEmail('guest1733912345678abcd@tahamsbd.com')).toBe(true);
    expect(isGuestEmail('GUEST-ABC@TAHAMSBD.COM')).toBe(true);
    expect(isGuestEmail(null)).toBe(true);
    expect(isGuestEmail('guest@gmail.com')).toBe(false);
    expect(isGuestEmail('rahim@tahamsbd.com')).toBe(false);
    expect(isGuestEmail('guest.someone@tahamsbd.com')).toBe(false);
  });

  it('one phone, however it was typed', () => {
    for (const p of ['01712345678', '+8801712345678', '8801712345678', '017 1234-5678', '1712345678']) {
      expect(phoneKey(p)).toBe('01712345678');
    }
    expect(phoneKey('')).toBeNull();
    expect(phoneKey(null)).toBeNull();
    expect(phoneKey('12345')).toBe('12345');
  });

  it('masks phones', () => {
    expect(maskPhone('01712345678')).toBe('017••••5678');
    expect(maskPhone('12345')).toBe('•••45');
    expect(maskPhone(null)).toBeNull();
  });
});

describe('paging and params', () => {
  it('pages, with a bigger cap only for exporters', () => {
    expect(parsePaging({}, false)).toEqual({ page: 1, pageSize: 25, offset: 0 });
    expect(parsePaging({ page: '3', pageSize: '10' }, false)).toEqual({ page: 3, pageSize: 10, offset: 20 });
    expect(parsePaging({ pageSize: String(MAX_PAGE_SIZE) }, false).pageSize).toBe(MAX_PAGE_SIZE);
    expect400(() => parsePaging({ pageSize: String(MAX_PAGE_SIZE + 1) }, false));
    expect(parsePaging({ pageSize: String(MAX_EXPORT_PAGE_SIZE) }, true).pageSize).toBe(MAX_EXPORT_PAGE_SIZE);
    expect400(() => parsePaging({ pageSize: String(MAX_EXPORT_PAGE_SIZE + 1) }, true));
    for (const bad of ['0', '-1', '1.5', 'abc', '1e3', '1; drop']) {
      expect400(() => parsePaging({ page: bad }, false));
    }
  });

  it('whole-number params with bounds', () => {
    expect(parseIntParam(undefined, 'x', { def: 5, min: 0, max: 10 })).toBe(5);
    expect(parseIntParam('0', 'x', { def: 5, min: 0, max: 10 })).toBe(0);
    expect400(() => parseIntParam('11', 'x', { def: 5, min: 0, max: 10 }));
  });

  it('sort keys come from a whitelist only', () => {
    expect(pickOne(undefined, 'sort', ['a', 'b'] as const, 'a')).toBe('a');
    expect(pickOne('b', 'sort', ['a', 'b'] as const, 'a')).toBe('b');
    expect400(() => pickOne('a; drop table x', 'sort', ['a', 'b'] as const, 'a'));
    expect400(() => pickOne(['a'], 'sort', ['a', 'b'] as const, 'a'));
  });

  it('search text escapes LIKE wildcards', () => {
    expect(likePattern('  tee ')).toBe('%tee%');
    expect(likePattern('50%_off\\')).toBe('%50\\%\\_off\\\\%');
    expect(likePattern('   ')).toBeNull();
    expect(likePattern(undefined)).toBeNull();
    expect400(() => likePattern(['x']));
  });

  it('ratio is null when there is nothing to divide by', () => {
    expect(ratio(1, 3)).toBe(0.3333);
    expect(ratio(0, 0)).toBeNull();
  });
});
