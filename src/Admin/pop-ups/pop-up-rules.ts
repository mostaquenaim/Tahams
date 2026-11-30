/* eslint-disable prettier/prettier */
// Pure rules for storefront pop-ups: time parsing, input checks and status.
// No database or Nest code here, so pop-up-rules.spec.ts can test it all.
//
// The one rule that decides what customers see:
//   LIVE = enabled AND startsAt <= now < endsAt     (now = the database clock)
// The database refuses two enabled pop-ups whose windows overlap (exclusion
// constraint on pop_up), so at most one pop-up is ever live.

export const BD_TIME_ZONE = 'Asia/Dhaka';
export const TITLE_MAX = 80;
export const URL_MAX = 500;
export const MIN_RUN_MS = 60 * 1000; // 1 minute
export const MAX_RUN_DAYS = 366;
const MAX_RUN_MS = MAX_RUN_DAYS * 24 * 60 * 60 * 1000;
const EARLIEST = Date.UTC(2020, 0, 1);
const LATEST = Date.UTC(2100, 0, 1);

export type PopUpStatus = 'live' | 'scheduled' | 'ended' | 'off';

export type PopUpInput = {
  title: string;
  url: string | null;
  startsAt: Date;
  endsAt: Date;
  enabled: boolean;
};

export type FieldProblems = Partial<
  Record<'title' | 'url' | 'startsAt' | 'endsAt' | 'enabled' | 'version' | 'image' | 'body', string>
>;

/* ------------------------------------------------------------------ */
/* Time                                                                */
/* ------------------------------------------------------------------ */

// ISO 8601 with an explicit offset, e.g. 2026-11-27T17:00+06:00 or ...Z.
// A time WITHOUT an offset is refused: "17:00" alone is ambiguous (server
// time? Bangladesh time?), which is exactly what broke pop-up times before.
const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

// Returns the exact instant, or null if the text isn't a real, offset-bearing
// date-time (also rejects impossible dates such as 2026-02-30).
export function parseInstant(raw: unknown): Date | null {
  if (typeof raw !== 'string') return null;
  const m = ISO_WITH_OFFSET.exec(raw.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s = '0', ms = '0', zone, sign, oh, om] = m;
  const year = +y, month = +mo, day = +d, hour = +h, minute = +mi, second = +s;
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;

  let offsetMinutes = 0;
  if (zone !== 'Z') {
    if (+oh > 14 || +om > 59) return null;
    offsetMinutes = (sign === '-' ? -1 : 1) * (+oh * 60 + +om);
  }
  const wallClockAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, +ms.padEnd(3, '0'));
  const instant = wallClockAsUtc - offsetMinutes * 60 * 1000;
  if (instant < EARLIEST || instant > LATEST) return null;
  return new Date(instant);
}

const bdFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: BD_TIME_ZONE,
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

// "27 Nov 2026, 5:00 pm" in Bangladesh time, for messages.
export const formatBd = (date: Date): string => bdFormatter.format(date);

/* ------------------------------------------------------------------ */
/* Status                                                              */
/* ------------------------------------------------------------------ */

export function statusOf(
  p: { enabled: boolean; startsAt: Date | null; endsAt: Date | null },
  now: Date,
): PopUpStatus {
  if (!p.enabled || !p.startsAt || !p.endsAt) return 'off';
  const t = now.getTime();
  if (t < p.startsAt.getTime()) return 'scheduled';
  if (t >= p.endsAt.getTime()) return 'ended';
  return 'live';
}

// Half-open windows [start, end): one ending at 17:00 and the next starting
// at 17:00 do NOT overlap. Must match the database constraint ('[)').
export const windowsOverlap = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) =>
  aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();

/* ------------------------------------------------------------------ */
/* Input                                                               */
/* ------------------------------------------------------------------ */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function checkTitle(raw: unknown): { value?: string; problem?: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { problem: 'Title is required.' };
  const value = raw.trim().replace(/\s+/g, ' ');
  if (value.length > TITLE_MAX) return { problem: `Title must be at most ${TITLE_MAX} characters.` };
  if (CONTROL_CHARS.test(value)) return { problem: 'Title contains characters that are not allowed.' };
  return { value };
}

// Empty -> null (no link). Otherwise a page on this site ("/categories/eid")
// or a full http(s) address. Anything else (javascript:, data:, "//evil.com")
// is refused, because the storefront turns this into a clickable link.
export function checkUrl(raw: unknown): { value?: string | null; problem?: string } {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'string') return { problem: 'Link must be text.' };
  const value = raw.trim();
  if (!value) return { value: null };
  if (value.length > URL_MAX) return { problem: `Link must be at most ${URL_MAX} characters.` };
  if (CONTROL_CHARS.test(value) || /\s|\\/.test(value)) {
    return { problem: 'Link cannot contain spaces or backslashes.' };
  }
  if (value.startsWith('/')) {
    if (value.startsWith('//')) return { problem: 'Use a full address (https://...) for other sites.' };
    return { value };
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { problem: 'Enter a page on this site (starting with /) or a full address starting with https://.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { problem: 'Only http:// and https:// links are allowed.' };
  }
  if (!parsed.hostname) return { problem: 'That address has no website in it.' };
  return { value };
}

export function parseBoolean(raw: unknown): boolean | null {
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  return null;
}

export function parseVersion(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

const FORM_FIELDS = ['title', 'url', 'startsAt', 'endsAt', 'enabled'] as const;

// Checks a full create/edit form. `version` is checked separately (edits only).
// `now` must be the database clock. Problems are keyed by field so the admin
// form can show each one next to its input.
export function checkPopUpInput(
  body: unknown,
  mode: 'create' | 'update',
  now: Date,
  allowedExtra: string[] = [],
): { value?: PopUpInput; problems: FieldProblems } {
  const problems: FieldProblems = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { problems: { body: 'Send the pop-up fields.' } };
  }
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter(
    (k) => !(FORM_FIELDS as readonly string[]).includes(k) && !allowedExtra.includes(k),
  );
  if (unknown.length) problems.body = `Unknown field(s): ${unknown.join(', ')}.`;

  const title = checkTitle(b.title);
  if (title.problem) problems.title = title.problem;

  const url = checkUrl(b.url);
  if (url.problem) problems.url = url.problem;

  const enabled = parseBoolean(b.enabled);
  if (enabled === null) problems.enabled = 'Choose whether the pop-up is on or off.';

  const startsAt = parseInstant(b.startsAt);
  const endsAt = parseInstant(b.endsAt);
  if (!startsAt) problems.startsAt = 'Choose a valid start date and time.';
  if (!endsAt) problems.endsAt = 'Choose a valid end date and time.';

  if (startsAt && endsAt) {
    const run = endsAt.getTime() - startsAt.getTime();
    if (run < MIN_RUN_MS) {
      problems.endsAt = 'End must be at least 1 minute after the start.';
    } else if (run > MAX_RUN_MS) {
      problems.endsAt = `A pop-up can run for at most ${MAX_RUN_DAYS} days.`;
    } else if (endsAt.getTime() <= now.getTime()) {
      // Creating something that is already over is always a mistake. An edit
      // may keep a past end only while the pop-up stays off (e.g. renaming
      // an old one); an enabled pop-up that has ended would never show.
      if (mode === 'create' || enabled) {
        problems.endsAt = `This end time has already passed (it is now ${formatBd(now)} in Bangladesh). Choose a later end time${mode === 'update' ? ', or turn the pop-up off' : ''}.`;
      }
    }
  }

  if (Object.keys(problems).length) return { problems };
  return {
    value: { title: title.value!, url: url.value ?? null, startsAt: startsAt!, endsAt: endsAt!, enabled: enabled! },
    problems,
  };
}

// The first problem, as one plain sentence (the admin UI shows `message`).
export const firstProblem = (problems: FieldProblems): string =>
  Object.values(problems).find(Boolean) || 'Invalid pop-up.';

/* ------------------------------------------------------------------ */
/* Images                                                              */
/* ------------------------------------------------------------------ */

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

// True when the first bytes really are a JPEG / PNG / GIF / WebP, whatever
// the browser claimed the file was.
export function looksLikeImage(head: Buffer): boolean {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'))) return true;
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return true;
  return false;
}

// Only plain file names directly inside ./uploads may ever be deleted.
export const isSafeUploadName = (name: unknown): name is string =>
  typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith('.') && name.length <= 255;
