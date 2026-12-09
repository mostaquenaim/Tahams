import {
  LabelRow,
  MenuInputError,
  TypeRow,
  buildSections,
  effectiveLabelId,
  freeSlug,
  labelDeleteBlocker,
  legacySeriesSlug,
  nameKey,
  nextAliases,
  orderMismatch,
  parseName,
  parseOrder,
  slugify,
} from './menu-rules';

const label = (id: number, name: string, sortOrder: number, isDefault = false, subCategoryId = 1): LabelRow => ({
  id,
  name,
  sortOrder,
  isDefault,
  subCategoryId,
});
const type = (id: number, name: string, navLabelId: number | null = null, categoryId = 1): TypeRow => ({
  id,
  name,
  categoryId,
  navLabelId,
});

describe('parseName', () => {
  it('trims and keeps one space between words', () => {
    expect(parseName('  Lumina   by  Tahams ', 'group')).toBe('Lumina by Tahams');
  });
  it.each([[''], ['   '], [null], [5], [{}]])('refuses %j', (value) => {
    expect(() => parseName(value, 'label')).toThrow(MenuInputError);
  });
  it('allows 40 characters, refuses 41', () => {
    expect(parseName('x'.repeat(40), 'label')).toHaveLength(40);
    expect(() => parseName('x'.repeat(41), 'label')).toThrow(/at most 40/);
  });
  it('compares names ignoring capitals and spaces', () => {
    expect(nameKey(' Elite  Wear ')).toBe(nameKey('elite wear'));
  });
});

describe('slugs', () => {
  it('slugify matches the storefront', () => {
    expect(slugify('Winter 26')).toBe('winter-26');
    expect(slugify('Lumina by Tahams')).toBe('lumina-by-tahams');
    expect(slugify('  Kids - Boys ')).toBe('kids-boys');
    expect(slugify('Perfume de Tahams!')).toBe('perfume-de-tahams');
  });

  it('legacy slug: men-/women- only for a one-gender series of a gender pair', () => {
    expect(legacySeriesSlug({ name: 'Adults', isGenderVaried: true, isForMen: true, isForWomen: false })).toBe('men-adults');
    expect(legacySeriesSlug({ name: 'Adults', isGenderVaried: true, isForMen: false, isForWomen: true })).toBe(
      'women-adults',
    );
    expect(legacySeriesSlug({ name: 'Winter 26', isGenderVaried: false, isForMen: true, isForWomen: true })).toBe(
      'winter-26',
    );
    expect(legacySeriesSlug({ name: 'Odd', isGenderVaried: true, isForMen: true, isForWomen: true })).toBe('odd');
  });

  it('freeSlug: base, then group prefix, then a number', () => {
    expect(freeSlug('adults', new Set())).toBe('adults');
    expect(freeSlug('adults', new Set(['adults']), 'men')).toBe('men-adults');
    expect(freeSlug('adults', new Set(['adults', 'men-adults']), 'men')).toBe('adults-2');
    expect(freeSlug('adults', new Set(['adults', 'adults-2']))).toBe('adults-3');
    expect(freeSlug('', new Set())).toBe('menu');
  });

  it('nextAliases keeps the old slug first, drops the new one and repeats', () => {
    expect(nextAliases(['men-toddler'], 'toddler-boys', 'kids-boys')).toEqual(['toddler-boys', 'men-toddler']);
    expect(nextAliases(['kids-boys', 'x'], 'y', 'kids-boys')).toEqual(['y', 'x']);
    expect(nextAliases([], 'same', 'same')).toEqual([]);
    expect(nextAliases(null, null, 'a')).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => `old-${i}`);
    expect(nextAliases(many, 'newest-old', 'now')).toHaveLength(20);
  });
});

describe('labels', () => {
  const labels = [label(10, 'Elite', 0), label(11, 'Regular', 1, true), label(20, 'Other category', 0, true, 2)];

  it('a type is under its own label, else the default', () => {
    expect(effectiveLabelId(type(1, 'Hoodie', 10), labels)).toBe(10);
    expect(effectiveLabelId(type(2, 'Tee', null), labels)).toBe(11);
    expect(effectiveLabelId(type(3, 'Tee', 999), labels)).toBe(11); // label gone
  });

  it("a label of another category doesn't count (type moved)", () => {
    expect(effectiveLabelId(type(4, 'Tee', 20), labels)).toBe(11);
  });

  it('no labels: null', () => {
    expect(effectiveLabelId(type(5, 'Tee', null, 7), labels)).toBeNull();
  });

  it('no default flagged: the first label takes the rest', () => {
    const noDefault = [label(30, 'B', 1, false, 3), label(31, 'A', 0, false, 3)];
    expect(effectiveLabelId(type(6, 'Tee', null, 3), noDefault)).toBe(31);
  });

  it('sections: label order, types A-Z, empty labels left out', () => {
    const own = [label(1, 'Regular', 1, true), label(2, 'Elite', 0), label(3, 'Empty', 2)];
    const types = [
      type(1, 'Sweatshirt', 2),
      type(2, 'Henley', null),
      type(3, 'full Sleeve Polo', 1),
      type(4, 'Kangaroo Pocket Hoodie', 2),
      type(9, 'Elsewhere', null, 99),
    ];
    expect(buildSections(1, own, types)).toEqual([
      { label: 'Elite', labelId: 2, types: [{ id: 4, name: 'Kangaroo Pocket Hoodie' }, { id: 1, name: 'Sweatshirt' }] },
      { label: 'Regular', labelId: 1, types: [{ id: 3, name: 'full Sleeve Polo' }, { id: 2, name: 'Henley' }] },
    ]);
  });

  it('sections: no labels, one plain list (even when empty)', () => {
    expect(buildSections(5, [], [type(2, 'b', null, 5), type(1, 'A', null, 5)])).toEqual([
      { label: null, labelId: null, types: [{ id: 1, name: 'A' }, { id: 2, name: 'b' }] },
    ]);
    expect(buildSections(6, [], [])).toEqual([{ label: null, labelId: null, types: [] }]);
  });

  it('the default may go only when it is the last label', () => {
    const own = [label(1, 'Regular', 0, true), label(2, 'Elite', 1)];
    expect(labelDeleteBlocker(own[0], own)).toMatch(/default label/);
    expect(labelDeleteBlocker(own[1], own)).toBeNull();
    expect(labelDeleteBlocker(own[0], [own[0]])).toBeNull();
  });
});

describe('menu order', () => {
  const groups = [{ id: 1 }, { id: 2 }];
  const series = [
    { id: 10, navGroupId: 1 },
    { id: 11, navGroupId: 1 },
    { id: 12, navGroupId: null },
    { id: 13, navGroupId: null },
  ];
  const good = {
    top: [
      { type: 'series' as const, id: 12 },
      { type: 'group' as const, id: 2 },
      { type: 'group' as const, id: 1 },
      { type: 'series' as const, id: 13 },
    ],
    groups: [
      { id: 1, series: [11, 10] },
      { id: 2, series: [] },
    ],
  };

  it('accepts a full, current order', () => {
    expect(orderMismatch(good, groups, series)).toBeNull();
    expect(orderMismatch({ ...good, groups: [good.groups[0]] }, groups, series)).toBeNull(); // empty group may be left out
  });

  it.each([
    ['a series missing', { ...good, top: good.top.slice(0, 3) }],
    ['a series twice', { ...good, top: [...good.top, { type: 'series', id: 12 }] }],
    ['a grouped series at the top', { ...good, top: [...good.top, { type: 'series', id: 10 }] }],
    ['an unknown group', { ...good, top: [...good.top, { type: 'group', id: 9 }] }],
    ['a group short of a series', { ...good, groups: [{ id: 1, series: [11] }] }],
    ['a series in the wrong group', { ...good, groups: [{ id: 1, series: [11, 12] }] }],
    ['a group listed twice', { ...good, groups: [...good.groups, { id: 1, series: [10, 11] }] }],
    ['an unknown group list', { ...good, groups: [...good.groups, { id: 9, series: [] }] }],
  ])('refuses %s', (_, input: any) => {
    expect(orderMismatch(input, groups, series)).toMatch(/Reload/);
  });

  it('parseOrder checks the shape', () => {
    expect(parseOrder({ top: [{ type: 'group', id: 1 }], groups: [{ id: 1, series: [2] }] })).toEqual({
      top: [{ type: 'group', id: 1 }],
      groups: [{ id: 1, series: [2] }],
    });
    for (const bad of [
      null,
      {},
      { top: [], groups: [], extra: 1 },
      { top: [{ type: 'label', id: 1 }], groups: [] },
      { top: [{ type: 'group', id: '1' }], groups: [] },
      { top: [{ type: 'group', id: 1, x: 1 }], groups: [] },
      { top: [], groups: [{ id: 1, series: ['2'] }] },
      { top: [], groups: [{ id: 0, series: [] }] },
    ]) {
      expect(() => parseOrder(bad)).toThrow(MenuInputError);
    }
  });
});
