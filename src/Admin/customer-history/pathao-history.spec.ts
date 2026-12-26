import axios from 'axios';
import { normalizeBdPhone, parseOrderIds, parseUserSuccess } from './pathao-history';
import {
  MAX_PER_MINUTE,
  PathaoHistoryService,
  PAUSE_MS,
  REUSE_MS,
} from './pathao-history.service';

const PHONE = '01712345678';
const counts = (total: unknown, ok: unknown, extra = {}) => ({
  data: {
    customer: { total_delivery: total, successful_delivery: ok, ...extra },
  },
});

describe('normalizeBdPhone', () => {
  it.each([PHONE, '8801712345678', '+880 1712-345678', '008801712345678'])(
    'accepts %s',
    (input) => expect(normalizeBdPhone(input)).toBe(PHONE),
  );
  it.each(['', null, undefined, '0171234567', '01212345678', 'abc', {}])(
    'refuses %p',
    (input) => expect(normalizeBdPhone(input)).toBeNull(),
  );
});

describe('parseUserSuccess', () => {
  it('works out the counts and ratio', () => {
    expect(parseUserSuccess(PHONE, counts(12, 10))).toEqual({
      phone: PHONE,
      found: true,
      total: 12,
      delivered: 10,
      notDelivered: 2,
      successRatio: 83.3,
      rating: null,
    });
  });
  it('no record: not found, no made-up 0% ratio', () => {
    for (const body of [counts(0, 0), { data: { customer: null } }]) {
      expect(parseUserSuccess(PHONE, body)).toMatchObject({
        found: false,
        successRatio: null,
      });
    }
  });
  it('shows a rating when there are no counts', () => {
    const body = { data: { customer: { customer_rating: 'good_customer' } } };
    expect(parseUserSuccess(PHONE, body)).toMatchObject({
      found: true,
      total: null,
      rating: 'good_customer',
    });
  });
  // seen in production 2026-12-26: no `customer` at all
  it('reads an answer that has only a rating', () => {
    const body = (customer_rating: unknown) => ({
      data: { version: 2, address_book: null, customer_rating },
    });
    expect(parseUserSuccess(PHONE, body('new_customer'))).toEqual({
      phone: PHONE,
      found: true,
      total: null,
      delivered: null,
      notDelivered: null,
      successRatio: null,
      rating: 'new_customer',
    });
    for (const none of [null, '']) {
      expect(parseUserSuccess(PHONE, body(none))).toMatchObject({
        found: false,
        rating: null,
      });
    }
    expect(parseUserSuccess(PHONE, body({ level: 3 }))).toBeNull();
  });
  it.each([
    [undefined],
    ['<html>'],
    [{}],
    [{ data: {} }],
    [{ data: { customer: {} } }],
    [counts(2, 5)],
  ])('unknown shape %j is null, not zero orders', (body) => {
    expect(parseUserSuccess(PHONE, body)).toBeNull();
  });
});

it('parseOrderIds keeps real ids once', () => {
  expect(parseOrderIds('12,15,15,x,-1,1.5,')).toEqual([12, 15]);
  expect(parseOrderIds(undefined)).toEqual([]);
});

describe('PathaoHistoryService', () => {
  const env = process.env;
  const login = { data: { access_token: 'tok', expires_in: 3600 } };
  let post: jest.SpyInstance;
  let service: PathaoHistoryService;
  let saved: { save: jest.Mock; find: jest.Mock; findOne: jest.Mock };
  let orders: { find: jest.Mock };

  beforeEach(() => {
    process.env = { ...env, PATHAO_USERNAME: 'u', PATHAO_PASSWORD: 'p' };
    delete process.env.PATHAO_MERCHANT_USERNAME;
    delete process.env.PATHAO_MERCHANT_PASSWORD;
    post = jest.spyOn(axios, 'post');
    saved = { save: jest.fn(), find: jest.fn(), findOne: jest.fn() };
    orders = { find: jest.fn() };
    service = new PathaoHistoryService(saved as any, orders as any);
    jest.spyOn((service as any).logger, 'error').mockImplementation();
  });
  afterEach(() => {
    process.env = env;
    jest.restoreAllMocks();
  });

  const answer = (lookup: () => any) =>
    post.mockImplementation(async (url: string) =>
      url.endsWith('/login') ? login : lookup(),
    );
  const logins = () =>
    post.mock.calls.filter(([url]) => url.endsWith('/login')).length;

  it('logs in once for several lookups, also at the same time', async () => {
    answer(() => ({ data: counts(4, 3) }));
    await Promise.all([service.lookup(PHONE), service.lookup(PHONE)]);
    await service.lookup(PHONE);
    expect(logins()).toBe(1);
  });

  const lookups = () => post.mock.calls.length - logins();
  const number = (i: number) => `0171234567${i}`;
  const row = (ageMs: number) => ({
    phone: PHONE,
    found: true,
    total: 4,
    delivered: 3,
    rating: null,
    checkedAt: new Date(Date.now() - ageMs),
  });

  it('reuses a fresh saved answer, asks again when it is old', async () => {
    answer(() => ({ data: counts(9, 9) }));
    saved.findOne.mockResolvedValue(row(REUSE_MS - 60_000));
    await expect(service.lookup(PHONE)).resolves.toMatchObject({ total: 4 });
    expect(post).not.toHaveBeenCalled();
    saved.findOne.mockResolvedValue(row(REUSE_MS + 60_000));
    await expect(service.lookup(PHONE)).resolves.toMatchObject({ total: 9 });
  });

  it('stops at our own limit, and opens again a minute later', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    answer(() => ({ data: counts(4, 3) }));
    for (let i = 0; i < MAX_PER_MINUTE; i++) await service.lookup(number(i));
    await expect(service.lookup(number(9))).rejects.toMatchObject({
      status: 429,
    });
    expect(lookups()).toBe(MAX_PER_MINUTE);
    now.mockReturnValue(1_000_000 + 60_001);
    await expect(service.lookup(number(9))).resolves.toBeDefined();
  });

  it.each([
    ['a Pathao 429', false, 429],
    ['a refused login', true, 400],
  ])('%s pauses every lookup for a while', async (_, onLogin, status) => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    post.mockImplementation(async (url: string) => {
      if (url.endsWith('/login') && !onLogin) return login;
      throw { response: { status } };
    });
    await expect(service.lookup(PHONE)).rejects.toMatchObject({ status: 502 });
    const calls = post.mock.calls.length;
    await expect(service.lookup(PHONE)).rejects.toMatchObject({ status: 429 });
    expect(post.mock.calls.length).toBe(calls);
    now.mockReturnValue(1_000_000 + PAUSE_MS + 1);
    await expect(service.lookup(PHONE)).rejects.toMatchObject({ status: 502 });
  });

  it('saves the answer, and still gives it when saving fails', async () => {
    answer(() => ({ data: counts(4, 3) }));
    saved.save.mockRejectedValue(new Error('db down'));
    await expect(service.lookup(PHONE)).resolves.toMatchObject({ total: 4 });
    expect(saved.save).toHaveBeenCalledWith(
      expect.objectContaining({ phone: PHONE, total: 4, delivered: 3 }),
    );
  });

  it('a failed lookup never overwrites the saved answer', async () => {
    answer(() => ({ data: { data: {} } }));
    await expect(service.lookup(PHONE)).rejects.toMatchObject({ status: 502 });
    expect(saved.save).not.toHaveBeenCalled();
  });

  it('saved answers reach every order of the number, without Pathao', async () => {
    orders.find.mockResolvedValue([
      { id: 1, phone_no: PHONE },
      { id: 2, phone_no: '+8801712345678' },
      { id: 3, phone_no: '01812345678' },
      { id: 4, phone_no: 'junk' },
    ]);
    saved.find.mockResolvedValue([
      { phone: PHONE, found: true, total: 4, delivered: 3, rating: null },
    ]);
    const result = await service.savedForOrders([1, 2, 3, 4]);
    expect(Object.keys(result)).toEqual(['1', '2']);
    expect(result[2]).toMatchObject({ notDelivered: 1, successRatio: 75 });
    expect(post).not.toHaveBeenCalled();
  });

  it('logs in again once when the token was revoked', async () => {
    let calls = 0;
    answer(() => {
      if (++calls === 1) throw { response: { status: 401 } };
      return { data: counts(4, 3) };
    });
    await expect(service.lookup(PHONE)).resolves.toMatchObject({ total: 4 });
    expect(logins()).toBe(2);
  });

  // a 401 would log the admin out of our own panel
  it.each([401, 403, 429, 500])('Pathao %i becomes 502', async (status) => {
    answer(() => {
      throw { response: { status } };
    });
    await expect(service.lookup(PHONE)).rejects.toMatchObject({ status: 502 });
  });

  it.each([
    [{ response: { status: 400 } }, /refused the login/],
    [{ code: 'ECONNABORTED' }, /Could not reach Pathao/],
    [{ response: { status: 503 } }, /Could not reach Pathao/],
  ])('login failure %j is 502 and says why', async (err, message) => {
    post.mockRejectedValue(err);
    await expect(service.lookup(PHONE)).rejects.toMatchObject({
      status: 502,
      message: expect.stringMatching(message),
    });
  });

  it('missing login settings are 503', async () => {
    delete process.env.PATHAO_PASSWORD;
    await expect(service.lookup(PHONE)).rejects.toMatchObject({ status: 503 });
  });

  it('a bad number is 400 and never sent to Pathao', async () => {
    await expect(service.lookup('123')).rejects.toMatchObject({ status: 400 });
    expect(post).not.toHaveBeenCalled();
  });
});
