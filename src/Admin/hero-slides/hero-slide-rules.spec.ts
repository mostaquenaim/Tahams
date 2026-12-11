/* eslint-disable prettier/prettier */
import {
  MAX_BUTTONS,
  checkButtons,
  checkOrder,
  checkSlideInput,
  checkText,
} from './hero-slide-rules';

const base = { alt: 'Winter coats', enabled: 'true' };

describe('checkText', () => {
  it('trims and folds spaces', () => {
    expect(checkText('  New   season ', 'X', 40, false)).toEqual({ value: 'New season' });
  });
  it('empty is null when optional, a problem when required', () => {
    expect(checkText('   ', 'X', 40, false)).toEqual({ value: null });
    expect(checkText(undefined, 'X', 40, false)).toEqual({ value: null });
    expect(checkText('', 'Alt', 40, true).problem).toMatch(/required/);
  });
  it('enforces the length limit', () => {
    expect(checkText('a'.repeat(41), 'X', 40, false).problem).toMatch(/at most 40/);
    expect(checkText('a'.repeat(40), 'X', 40, false).value).toHaveLength(40);
  });
  it('refuses control characters and non-text', () => {
    expect(checkText('a\u0000b', 'X', 40, false).problem).toBeTruthy();
    expect(checkText(5, 'X', 40, false).problem).toMatch(/text/);
  });
});

describe('checkButtons', () => {
  it('reads a JSON string or an array', () => {
    const list = [{ text: 'Customize Now', url: '/customize-tee' }];
    expect(checkButtons(JSON.stringify(list))).toEqual({ value: list });
    expect(checkButtons(list)).toEqual({ value: list });
  });
  it('none is fine', () => {
    expect(checkButtons(undefined)).toEqual({ value: [] });
    expect(checkButtons('')).toEqual({ value: [] });
    expect(checkButtons('[]')).toEqual({ value: [] });
  });
  it(`at most ${MAX_BUTTONS}`, () => {
    const b = { text: 'Go', url: '/' };
    expect(checkButtons([b, b, b]).problem).toMatch(/at most 2/);
  });
  it('each needs text and a safe link', () => {
    expect(checkButtons([{ text: '', url: '/x' }]).problem).toMatch(/text is required/);
    expect(checkButtons([{ text: 'Go' }]).problem).toMatch(/needs a link/);
    expect(checkButtons([{ text: 'Go', url: 'javascript:alert(1)' }]).problem).toMatch(/http/);
    expect(checkButtons([{ text: 'Go', url: '//evil.com' }]).problem).toBeTruthy();
    expect(checkButtons([{ text: 'a'.repeat(25), url: '/x' }]).problem).toMatch(/at most 24/);
  });
  it('numbers the button in messages when there are two', () => {
    expect(checkButtons([{ text: 'A', url: '/a' }, { text: 'B', url: 'ftp://x' }]).problem).toMatch(/^Button 2 link/);
  });
  it('refuses unknown fields and junk', () => {
    expect(checkButtons([{ text: 'A', url: '/a', style: 'x' }]).problem).toMatch(/unknown/);
    expect(checkButtons('{not json').problem).toMatch(/could not be read/);
    expect(checkButtons('{"a":1}').problem).toMatch(/could not be read/);
    expect(checkButtons(['x']).problem).toMatch(/could not be read/);
  });
});

describe('checkSlideInput', () => {
  it('accepts a minimal slide with defaults', () => {
    const { value } = checkSlideInput(base);
    expect(value).toEqual({
      alt: 'Winter coats',
      eyebrow: null,
      heading: null,
      subheading: null,
      buttons: [],
      slideUrl: null,
      textPosition: 'left',
      textColour: 'light',
      enabled: true,
    });
  });
  it('accepts a full slide', () => {
    const { value, problems } = checkSlideInput({
      ...base,
      eyebrow: 'New',
      heading: 'Winter 26',
      subheading: 'Warm and soft.',
      buttons: JSON.stringify([{ text: 'Shop', url: '/categories/winter' }, { text: 'More', url: 'https://tahamsbd.com/x' }]),
      textPosition: 'center',
      textColour: 'dark',
      enabled: 'false',
    });
    expect(problems).toEqual({});
    expect(value!.buttons).toHaveLength(2);
    expect(value!.textPosition).toBe('center');
    expect(value!.enabled).toBe(false);
  });
  it('needs a photo description', () => {
    expect(checkSlideInput({ enabled: 'true' }).problems.alt).toMatch(/required/);
  });
  it('buttons or a whole-slide link, not both', () => {
    const { problems } = checkSlideInput({
      ...base,
      buttons: [{ text: 'Go', url: '/a' }],
      slideUrl: '/b',
    });
    expect(problems.slideUrl).toMatch(/not both/);
    expect(checkSlideInput({ ...base, slideUrl: '/b' }).value!.slideUrl).toBe('/b');
  });
  it('refuses unknown positions, colours and fields', () => {
    expect(checkSlideInput({ ...base, textPosition: 'top' }).problems.textPosition).toBeTruthy();
    expect(checkSlideInput({ ...base, textColour: 'red' }).problems.textColour).toBeTruthy();
    expect(checkSlideInput({ ...base, position: 3 }).problems.body).toMatch(/position/);
    expect(checkSlideInput({ ...base, version: 3 }, ['version']).problems).toEqual({});
  });
  it('needs enabled', () => {
    expect(checkSlideInput({ alt: 'x' }).problems.enabled).toBeTruthy();
  });
  it('refuses a non-object body', () => {
    expect(checkSlideInput(null).problems.body).toBeTruthy();
    expect(checkSlideInput([]).problems.body).toBeTruthy();
  });
});

describe('checkOrder', () => {
  it('accepts every id exactly once', () => {
    expect(checkOrder({ ids: [3, 1, 2] }, [1, 2, 3])).toEqual({ value: [3, 1, 2] });
  });
  it('refuses missing, extra or repeated ids as "changed"', () => {
    expect(checkOrder({ ids: [1, 2] }, [1, 2, 3]).problem).toMatch(/changed/);
    expect(checkOrder({ ids: [1, 2, 3, 4] }, [1, 2, 3]).problem).toMatch(/changed/);
    expect(checkOrder({ ids: [1, 1, 2] }, [1, 2, 3]).problem).toMatch(/changed/);
  });
  it('refuses junk', () => {
    expect(checkOrder({ ids: ['1'] }, [1]).problem).toMatch(/Send ids/);
    expect(checkOrder({}, [1]).problem).toMatch(/Send ids/);
    expect(checkOrder({ ids: [1], x: 1 }, [1]).problem).toMatch(/Unknown/);
  });
});
