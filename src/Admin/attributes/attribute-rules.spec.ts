import {
  AttributeInputError,
  cleanName,
  colorCodeKey,
  deleteBlocker,
  isAttributeKind,
  nameKey,
  parseColorCode,
  parseName,
} from './attribute-rules';

describe('attribute rules', () => {
  it('kinds', () => {
    expect(isAttributeKind('colors')).toBe(true);
    expect(isAttributeKind('sizes')).toBe(true);
    expect(isAttributeKind('fabrics')).toBe(true);
    expect(isAttributeKind('Colors')).toBe(false);
    expect(isAttributeKind('users')).toBe(false);
    expect(isAttributeKind(undefined)).toBe(false);
  });

  it('cleans names and compares them without capitals', () => {
    expect(cleanName('  Navy \t  Blue ')).toBe('Navy Blue');
    expect(nameKey('NAVY  blue')).toBe(nameKey('navy Blue'));
    expect(nameKey('Navy Blue')).not.toBe(nameKey('NavyBlue'));
    expect(cleanName(5)).toBe('');
  });

  it('refuses empty, too long and non-text names', () => {
    expect(parseName(' XL ', 'sizes')).toBe('XL');
    expect(() => parseName('   ', 'sizes')).toThrow(AttributeInputError);
    expect(() => parseName(undefined, 'colors')).toThrow('Enter a colour name.');
    expect(() => parseName('x'.repeat(51), 'fabrics')).toThrow('at most 50');
    expect(parseName('x'.repeat(50), 'fabrics')).toHaveLength(50);
    expect(() => parseName(12, 'sizes')).toThrow('must be text');
  });

  it('colour codes: #RGB or #RRGGBB, stored upper case', () => {
    expect(parseColorCode('#1a2b3c')).toBe('#1A2B3C');
    expect(parseColorCode('1A2B3C')).toBe('#1A2B3C');
    expect(parseColorCode(' #abc ')).toBe('#AABBCC');
    expect(() => parseColorCode('red')).toThrow(AttributeInputError);
    expect(() => parseColorCode('#12345')).toThrow(AttributeInputError);
    expect(() => parseColorCode('')).toThrow('Pick the colour');
    expect(() => parseColorCode(undefined)).toThrow('Pick the colour');
    // a code saved before this check may be kept as it is
    expect(parseColorCode('navy', 'navy')).toBe('navy');
    expect(() => parseColorCode('navy', 'red')).toThrow(AttributeInputError);
  });

  it('colour code keys ignore # and capitals', () => {
    expect(colorCodeKey('#AABBCC')).toBe(colorCodeKey('aabbcc'));
    expect(colorCodeKey(null)).toBe('');
  });

  it('delete blockers name the products', () => {
    expect(deleteBlocker('sizes', 'XL', { products: 0, examples: [] })).toBeNull();
    expect(deleteBlocker('colors', 'Red', { products: 1, examples: ['Polo'] })).toBe(
      'Can\'t delete the colour "Red": 1 product still uses it (Polo). Change that product first.',
    );
    expect(
      deleteBlocker('fabrics', 'Cotton', { products: 5, examples: ['A', 'B', 'C'] }),
    ).toBe(
      'Can\'t delete the fabric "Cotton": 5 products still use it (A, B, C, ...). Change those products first.',
    );
    expect(
      deleteBlocker('fabrics', 'Cotton', { products: 2, examples: ['A', 'B'] }),
    ).toContain('(A, B).');
  });
});
