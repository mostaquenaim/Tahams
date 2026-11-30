import {
  checkPopUpInput,
  checkUrl,
  formatBd,
  isSafeUploadName,
  looksLikeImage,
  parseInstant,
  parseVersion,
  statusOf,
  windowsOverlap,
} from './pop-up-rules';

const NOW = new Date('2026-11-27T06:00:00Z'); // 12:00 noon in Bangladesh

const form = (over: Record<string, unknown> = {}) => ({
  title: 'Winter Sale',
  url: '/categories/winter',
  startsAt: '2026-11-27T17:00+06:00',
  endsAt: '2026-11-30T23:59+06:00',
  enabled: 'true',
  ...over,
});

describe('parseInstant', () => {
  it('reads Bangladesh time exactly', () => {
    expect(parseInstant('2026-11-27T17:00+06:00')!.toISOString()).toBe(
      '2026-11-27T11:00:00.000Z',
    );
    expect(parseInstant('2026-11-28T00:30:15+06:00')!.toISOString()).toBe(
      '2026-11-27T18:30:15.000Z',
    );
  });

  it('reads UTC and other offsets', () => {
    expect(parseInstant('2026-11-27T11:00:00.000Z')!.toISOString()).toBe(
      '2026-11-27T11:00:00.000Z',
    );
    expect(parseInstant('2026-11-27T06:00-05:00')!.toISOString()).toBe(
      '2026-11-27T11:00:00.000Z',
    );
  });

  it.each([
    ['no offset (ambiguous)', '2026-11-27T17:00'],
    ['date only', '2026-11-27'],
    ['impossible day', '2026-02-30T10:00+06:00'],
    ['not a leap year', '2027-02-29T10:00+06:00'],
    ['hour 24', '2026-11-27T24:00+06:00'],
    ['minute 60', '2026-11-27T10:60+06:00'],
    ['offset too large', '2026-11-27T10:00+15:00'],
    ['before 2020', '2019-12-31T10:00+06:00'],
    ['junk', 'tomorrow'],
    ['empty', ''],
  ])('refuses %s', (_label, value) => {
    expect(parseInstant(value)).toBeNull();
  });

  it('accepts a real leap day', () => {
    expect(parseInstant('2028-02-29T10:00+06:00')).not.toBeNull();
  });

  it('refuses non-strings', () => {
    expect(parseInstant(1764230400000)).toBeNull();
    expect(parseInstant(null)).toBeNull();
    expect(parseInstant(['2026-11-27T17:00+06:00'])).toBeNull();
  });
});

describe('formatBd', () => {
  it('always shows Bangladesh time', () => {
    expect(formatBd(new Date('2026-11-27T11:00:00Z'))).toBe(
      '27 Nov 2026, 5:00 pm',
    );
    // 20:30 UTC is already the next day in Dhaka
    expect(formatBd(new Date('2026-11-27T20:30:00Z'))).toBe(
      '28 Nov 2026, 2:30 am',
    );
  });
});

describe('statusOf', () => {
  const p = (over = {}) => ({
    enabled: true,
    startsAt: new Date('2026-11-27T05:00:00Z'),
    endsAt: new Date('2026-11-27T07:00:00Z'),
    ...over,
  });

  it('is live inside the window', () =>
    expect(statusOf(p(), NOW)).toBe('live'));
  it('is live exactly at the start (inclusive)', () =>
    expect(statusOf(p({ startsAt: NOW }), NOW)).toBe('live'));
  it('has ended exactly at the end (exclusive)', () =>
    expect(statusOf(p({ endsAt: NOW }), NOW)).toBe('ended'));
  it('is scheduled before the start', () =>
    expect(
      statusOf(p({ startsAt: new Date('2026-11-27T06:00:01Z') }), NOW),
    ).toBe('scheduled'));
  it('is off when disabled, whatever the times', () =>
    expect(statusOf(p({ enabled: false }), NOW)).toBe('off'));
  it('is off without a window', () =>
    expect(statusOf(p({ startsAt: null }), NOW)).toBe('off'));
});

describe('windowsOverlap (half-open, like the database constraint)', () => {
  const d = (s: string) => new Date(s);
  it('back-to-back windows do not overlap', () => {
    expect(
      windowsOverlap(
        d('2026-11-27T00:00Z'),
        d('2026-11-28T00:00Z'),
        d('2026-11-28T00:00Z'),
        d('2026-11-29T00:00Z'),
      ),
    ).toBe(false);
  });
  it('a shared minute overlaps', () => {
    expect(
      windowsOverlap(
        d('2026-11-27T00:00Z'),
        d('2026-11-28T00:01Z'),
        d('2026-11-28T00:00Z'),
        d('2026-11-29T00:00Z'),
      ),
    ).toBe(true);
  });
  it('containment overlaps', () => {
    expect(
      windowsOverlap(
        d('2026-11-01T00:00Z'),
        d('2026-11-30T00:00Z'),
        d('2026-11-10T00:00Z'),
        d('2026-11-11T00:00Z'),
      ),
    ).toBe(true);
  });
});

describe('checkUrl', () => {
  it.each([
    [undefined, null],
    ['', null],
    ['   ', null],
    ['/categories/eid', '/categories/eid'],
    [
      '/products/details/x-12?ref=popup#top',
      '/products/details/x-12?ref=popup#top',
    ],
    ['https://tahamsbd.com/sale', 'https://tahamsbd.com/sale'],
    ['http://example.com', 'http://example.com'],
  ])('accepts %p', (input, expected) => {
    expect(checkUrl(input)).toEqual({ value: expected });
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.com',
    '/\\evil.com',
    'www.tahamsbd.com',
    'ftp://example.com/file',
    'https://exa mple.com',
    '/path\nwith-newline',
  ])('refuses %p', (input) => {
    expect(checkUrl(input).problem).toBeTruthy();
  });

  it('refuses very long links', () => {
    expect(checkUrl('/' + 'a'.repeat(600)).problem).toMatch(/at most/);
  });
});

describe('checkPopUpInput', () => {
  it('accepts a valid form and normalises it', () => {
    const { value, problems } = checkPopUpInput(
      form({ title: '  Winter   Sale ' }),
      'create',
      NOW,
    );
    expect(problems).toEqual({});
    expect(value).toEqual({
      title: 'Winter Sale',
      url: '/categories/winter',
      startsAt: new Date('2026-11-27T11:00:00Z'),
      endsAt: new Date('2026-11-30T17:59:00Z'),
      enabled: true,
    });
  });

  it('accepts boolean enabled and an empty link', () => {
    const { value } = checkPopUpInput(
      form({ enabled: false, url: '' }),
      'create',
      NOW,
    );
    expect(value!.enabled).toBe(false);
    expect(value!.url).toBeNull();
  });

  it('allows a start in the past (starts immediately)', () => {
    const { problems } = checkPopUpInput(
      form({ startsAt: '2026-11-01T00:00+06:00' }),
      'create',
      NOW,
    );
    expect(problems).toEqual({});
  });

  it('reports every bad field at once', () => {
    const { value, problems } = checkPopUpInput(
      {
        title: '',
        url: 'javascript:x',
        startsAt: '2026-11-27T17:00',
        endsAt: 'nope',
        enabled: 'yes',
      },
      'create',
      NOW,
    );
    expect(value).toBeUndefined();
    expect(Object.keys(problems).sort()).toEqual([
      'enabled',
      'endsAt',
      'startsAt',
      'title',
      'url',
    ]);
  });

  it('refuses unknown fields', () => {
    expect(
      checkPopUpInput(form({ isActive: 'true' }), 'create', NOW).problems.body,
    ).toMatch(/isActive/);
  });

  it('refuses an end before or equal to the start', () => {
    expect(
      checkPopUpInput(form({ endsAt: '2026-11-27T17:00+06:00' }), 'create', NOW)
        .problems.endsAt,
    ).toMatch(/after the start/);
    expect(
      checkPopUpInput(form({ endsAt: '2026-11-27T16:00+06:00' }), 'create', NOW)
        .problems.endsAt,
    ).toMatch(/after the start/);
  });

  it('refuses runs longer than a year', () => {
    expect(
      checkPopUpInput(form({ endsAt: '2028-01-01T00:00+06:00' }), 'create', NOW)
        .problems.endsAt,
    ).toMatch(/366 days/);
  });

  it('refuses creating a pop-up that has already ended, even when off', () => {
    const past = form({
      startsAt: '2026-11-20T10:00+06:00',
      endsAt: '2026-11-27T11:59+06:00',
    });
    expect(checkPopUpInput(past, 'create', NOW).problems.endsAt).toMatch(
      /already passed/,
    );
    expect(
      checkPopUpInput({ ...past, enabled: 'false' }, 'create', NOW).problems
        .endsAt,
    ).toMatch(/already passed/);
  });

  it('on edit, allows a past end only while the pop-up stays off', () => {
    const past = form({
      startsAt: '2026-11-20T10:00+06:00',
      endsAt: '2026-11-27T11:59+06:00',
    });
    expect(
      checkPopUpInput({ ...past, enabled: 'false' }, 'update', NOW).problems,
    ).toEqual({});
    expect(checkPopUpInput(past, 'update', NOW).problems.endsAt).toMatch(
      /turn the pop-up off/,
    );
  });

  it('treats the end at exactly now as ended', () => {
    const atNow = form({
      startsAt: '2026-11-27T10:00+06:00',
      endsAt: '2026-11-27T12:00+06:00',
    });
    expect(checkPopUpInput(atNow, 'create', NOW).problems.endsAt).toMatch(
      /already passed/,
    );
  });

  it('refuses long or control-character titles', () => {
    expect(
      checkPopUpInput(form({ title: 'x'.repeat(81) }), 'create', NOW).problems
        .title,
    ).toMatch(/80/);
    expect(
      checkPopUpInput(form({ title: 'bad\u0007title' }), 'create', NOW).problems
        .title,
    ).toBeTruthy();
  });

  it('refuses a non-object body', () => {
    expect(checkPopUpInput(null, 'create', NOW).problems.body).toBeTruthy();
    expect(checkPopUpInput([], 'create', NOW).problems.body).toBeTruthy();
  });
});

describe('parseVersion', () => {
  it.each([
    [1, 1],
    ['3', 3],
    [' 7 ', 7],
  ])('reads %p', (input, out) => expect(parseVersion(input)).toBe(out));
  it.each([0, -1, 1.5, '1.5', 'abc', '', null, undefined, '1e3'])(
    'refuses %p',
    (input) => expect(parseVersion(input)).toBeNull(),
  );
});

describe('looksLikeImage', () => {
  it('recognises real image headers', () => {
    expect(looksLikeImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(
      looksLikeImage(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]),
      ),
    ).toBe(true);
    expect(looksLikeImage(Buffer.from('GIF89a......', 'latin1'))).toBe(true);
    expect(
      looksLikeImage(
        Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ', 'latin1'),
      ),
    ).toBe(true);
  });
  it('refuses anything else', () => {
    expect(
      looksLikeImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')),
    ).toBe(false);
    expect(looksLikeImage(Buffer.from('<html><script>'))).toBe(false);
    expect(
      looksLikeImage(Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVE', 'latin1')),
    ).toBe(false);
    expect(looksLikeImage(Buffer.alloc(0))).toBe(false);
  });
});

describe('isSafeUploadName', () => {
  it.each([
    'popup-1764230400000-a1b2c3d4e5f6.jpg',
    'basic-Green-m.jpg-1758711182203',
  ])('allows %p', (n) => expect(isSafeUploadName(n)).toBe(true));
  it.each([
    '../.env',
    'a/b.jpg',
    'seed-placeholder/popup.jpg',
    '.hidden',
    '',
    null,
    'a\\b.jpg',
  ])('refuses %p', (n) => expect(isSafeUploadName(n)).toBe(false));
});
