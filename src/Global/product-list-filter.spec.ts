import { BadRequestException } from '@nestjs/common';
import { parseProductListFilter } from './product-list-filter';

describe('parseProductListFilter', () => {
  it('no filter means every product', () => {
    expect(parseProductListFilter(undefined)).toEqual({});
    expect(parseProductListFilter(null)).toEqual({});
    expect(parseProductListFilter('')).toEqual({});
  });

  it('reads publishable as sent by the admin pages (query strings are text)', () => {
    expect(parseProductListFilter({ publishable: 'true' })).toEqual({ publishable: true });
    expect(parseProductListFilter({ publishable: 'false' })).toEqual({ publishable: false });
  });

  it('accepts real booleans (internal callers)', () => {
    expect(parseProductListFilter({ publishable: true })).toEqual({ publishable: true });
    expect(parseProductListFilter({ publishable: false })).toEqual({ publishable: false });
  });

  it.each([
    ['raw SQL text', '1=1'],
    ['a subquery', '(SELECT count(*) FROM users)>0'],
    ['an array', ['1=1']],
    ['a number', 5],
  ])('refuses %s', (_label, raw) => {
    expect(() => parseProductListFilter(raw)).toThrow(BadRequestException);
  });

  it.each([
    ['an unknown column', { buyingPrice: '100' }],
    ['SQL in the value', { publishable: "true' OR '1'='1" }],
    ['a nested object', { publishable: { $ne: 'x' } }],
    ['SQL in the key', { '1=1 OR publishable': 'true' }],
    ['a blank value', { publishable: '' }],
  ])('refuses %s', (_label, raw) => {
    expect(() => parseProductListFilter(raw)).toThrow(BadRequestException);
  });
});
