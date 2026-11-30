import { ArgumentMetadata, BadRequestException } from '@nestjs/common';
import { StrictValidation } from 'src/Global/Pipes/strict-validation.pipe';
import {
  DiscountPreviewQueryDto,
  MAX_DISCOUNT_PRODUCT_TYPES,
  UpdateDiscountDto,
  toIdList,
} from './update-discount.dto';

const body: ArgumentMetadata = { type: 'body', metatype: UpdateDiscountDto };
const query: ArgumentMetadata = {
  type: 'query',
  metatype: DiscountPreviewQueryDto,
};

const validBody = (value: unknown) => StrictValidation.transform(value, body);
const rejectsBody = (value: unknown) =>
  expect(validBody(value)).rejects.toBeInstanceOf(BadRequestException);

describe('UpdateDiscountDto', () => {
  it('accepts whole percentages from 0 to 100', async () => {
    for (const discountPercentage of [0, 1, 50, 100]) {
      await expect(
        validBody({ categoryIds: [1, 2], discountPercentage }),
      ).resolves.toEqual(
        expect.objectContaining({ categoryIds: [1, 2], discountPercentage }),
      );
    }
  });

  it.each([
    ['a decimal (integer column)', 12.5],
    ['a negative', -1],
    ['over 100', 101],
    ['a numeric string', '12'],
    ['null', null],
  ])('rejects %s discount', (_label, discountPercentage) =>
    rejectsBody({ categoryIds: [1], discountPercentage }),
  );

  it('rejects a missing discount', () => rejectsBody({ categoryIds: [1] }));

  it.each([
    ['empty (would be IN ())', []],
    ['not an array', 1],
    ['string ids', ['1']],
    ['decimal ids', [1.5]],
    ['zero / negative ids', [0, -3]],
    [
      'too many ids',
      Array.from({ length: MAX_DISCOUNT_PRODUCT_TYPES + 1 }, (_, i) => i + 1),
    ],
  ])('rejects categoryIds that are %s', (_label, categoryIds) =>
    rejectsBody({ categoryIds, discountPercentage: 10 }),
  );

  it('rejects unknown fields', () =>
    rejectsBody({ categoryIds: [1], discountPercentage: 10, price: 1 }));
});

describe('DiscountPreviewQueryDto', () => {
  const validQuery = (value: unknown) =>
    StrictValidation.transform(value, query);

  it('parses comma-separated and repeated ids', async () => {
    await expect(validQuery({ categoryIds: '3, 1,2' })).resolves.toEqual(
      expect.objectContaining({ categoryIds: [3, 1, 2] }),
    );
    await expect(validQuery({ categoryIds: ['4', '5'] })).resolves.toEqual(
      expect.objectContaining({ categoryIds: [4, 5] }),
    );
  });

  it.each([
    [{}],
    [{ categoryIds: '' }],
    [{ categoryIds: '1,abc' }],
    [{ categoryIds: '1.5' }],
    [{ categoryIds: '0x10' }],
  ])('rejects %j', (value) =>
    expect(validQuery(value)).rejects.toBeInstanceOf(BadRequestException),
  );
});

describe('toIdList', () => {
  it('leaves a missing value alone and refuses non-digit parts', () => {
    expect(toIdList(undefined)).toBeUndefined();
    expect(toIdList('7')).toEqual([7]);
    expect(toIdList('1,-2')).toEqual([1, NaN]);
  });
});
