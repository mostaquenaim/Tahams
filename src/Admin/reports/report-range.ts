/* Admin reports: the pure rules every report shares (no database here, so
 * all of it is unit-tested in report-range.spec.ts).
 *
 * DATES. Order dates ("buying-history".BuyingDate and the step dates) are
 * `timestamp without time zone`. TypeORM turns every Date (and the admin
 * timeline's ISO strings) into the Node process's LOCAL wall-clock time
 * before writing, so the stored value is the server's local time. On a server
 * running in Bangladesh time that IS Bangladesh time; the live server runs in
 * UTC, so its values are 6 hours behind. The reports read the server's own
 * clock (orderTimeOffsetMinutes) and shift every order date to Bangladesh
 * time in one place (orderTimeSql), with no setting to forget. Durations
 * between two stored dates are the same either way.
 *
 * A report covers whole Bangladesh days: from 00:00 on `from` up to, but not
 * including, 00:00 on the day after `to` - so the `to` day is included.
 */
import { BadRequestException } from '@nestjs/common';

export type GroupBy = 'day' | 'week' | 'month';
export const GROUP_BYS: GroupBy[] = ['day', 'week', 'month'];

/** Longest report: two years (731 days covers one leap day). */
export const MAX_RANGE_DAYS = 731;
/** Default when the page sends no dates. */
export const DEFAULT_RANGE_DAYS = 30;

export const DEFAULT_PAGE_SIZE = 25;
/** Biggest page a screen may ask for. */
export const MAX_PAGE_SIZE = 100;
/** Biggest page for staff who may export (the export fetches page by page). */
export const MAX_EXPORT_PAGE_SIZE = 500;

const DAY_MS = 24 * 60 * 60 * 1000;
const BD_OFFSET_MS = 6 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const bad = (message: string) =>
  new BadRequestException({ statusCode: 400, message });

/* ------------------------------------------------------------------ */
/* Calendar dates (YYYY-MM-DD), done in UTC so no time zone leaks in    */
/* ------------------------------------------------------------------ */

/** Epoch ms of 00:00 UTC on that date, or null when it isn't a real date. */
export const dateToMs = (value: unknown): number | null => {
  const m = DATE_RE.exec(String(value ?? ''));
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1) return null;
  const ms = Date.UTC(y, mo - 1, d);
  // 2026-02-30 rolls over into March: not a real date
  return new Date(ms).getUTCDate() === d ? ms : null;
};

export const msToDate = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 10);

export const addDays = (date: string, days: number): string => {
  const ms = dateToMs(date);
  if (ms === null) throw new Error(`not a date: ${date}`);
  return msToDate(ms + days * DAY_MS);
};

/** Today's date in Bangladesh. */
export const bdToday = (nowMs = Date.now()): string =>
  msToDate(nowMs + BD_OFFSET_MS);

/** Bangladesh wall-clock "now" as 'YYYY-MM-DD HH:MM:SS', the same form the
 * order dates are compared in (see orderTimeSql). */
export const bdNowWallClock = (nowMs = Date.now()): string =>
  new Date(nowMs + BD_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');

/* ------------------------------------------------------------------ */
/* The report range                                                    */
/* ------------------------------------------------------------------ */

export interface ReportRange {
  from: string; // first day, inclusive
  to: string; // last day, inclusive
  /** 00:00 of the first day: `at >= fromStart` */
  fromStart: string;
  /** 00:00 of the day after the last day: `at < toEnd` */
  toEnd: string;
  days: number;
  groupBy: GroupBy;
}

/**
 * Reads ?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=day|week|month.
 * Both dates are needed (the admin page always sends them); with neither,
 * the last 30 days ending today. Refuses: one date without the other, an
 * impossible date, from after to, more than two years, an unknown groupBy.
 */
export function parseRange(
  query: Record<string, unknown>,
  nowMs = Date.now(),
): ReportRange {
  const rawFrom = query?.from;
  const rawTo = query?.to;
  const hasFrom = rawFrom !== undefined && rawFrom !== '';
  const hasTo = rawTo !== undefined && rawTo !== '';

  let from: string;
  let to: string;
  if (!hasFrom && !hasTo) {
    to = bdToday(nowMs);
    from = addDays(to, -(DEFAULT_RANGE_DAYS - 1));
  } else {
    if (!hasFrom || !hasTo) throw bad('Send both from and to (YYYY-MM-DD).');
    if (typeof rawFrom !== 'string' || typeof rawTo !== 'string') {
      throw bad('from and to must be dates like 2026-12-31.');
    }
    if (dateToMs(rawFrom) === null) throw bad(`from is not a real date: ${rawFrom.slice(0, 20)}`);
    if (dateToMs(rawTo) === null) throw bad(`to is not a real date: ${rawTo.slice(0, 20)}`);
    from = rawFrom;
    to = rawTo;
  }

  const days = (dateToMs(to) - dateToMs(from)) / DAY_MS + 1;
  if (days < 1) throw bad('from must be on or before to.');
  if (days > MAX_RANGE_DAYS) {
    throw bad(`A report can cover at most ${MAX_RANGE_DAYS} days (two years).`);
  }

  const rawGroup = query?.groupBy;
  const groupBy = (rawGroup === undefined || rawGroup === '' ? defaultGroupBy(days) : rawGroup) as GroupBy;
  if (!GROUP_BYS.includes(groupBy)) throw bad('groupBy must be day, week or month.');

  return {
    from,
    to,
    fromStart: `${from} 00:00:00`,
    toEnd: `${addDays(to, 1)} 00:00:00`,
    days,
    groupBy,
  };
}

/** Days for up to ~3 months, weeks up to ~a year, months beyond. */
export const defaultGroupBy = (days: number): GroupBy =>
  days <= 92 ? 'day' : days <= 366 ? 'week' : 'month';

/* ------------------------------------------------------------------ */
/* Buckets for trends                                                  */
/* ------------------------------------------------------------------ */

/** Saturday on or before the date: the Bangladesh work week starts Saturday. */
export const weekStartOf = (date: string): string => {
  const ms = dateToMs(date);
  if (ms === null) throw new Error(`not a date: ${date}`);
  const dow = new Date(ms).getUTCDay(); // 0 Sun .. 6 Sat
  return msToDate(ms - ((dow + 1) % 7) * DAY_MS);
};

export const bucketOf = (date: string, groupBy: GroupBy): string =>
  groupBy === 'day'
    ? date
    : groupBy === 'week'
      ? weekStartOf(date)
      : date.slice(0, 7);

/** Every bucket the range touches, in order (so empty days show as 0). */
export function bucketKeys(range: Pick<ReportRange, 'from' | 'to' | 'groupBy'>): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (let d = range.from; d <= range.to; d = addDays(d, 1)) {
    const key = bucketOf(d, range.groupBy);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

/** Rows from SQL keyed by `bucket`, completed with zero rows for the
 * buckets that had nothing. */
export function fillBuckets<T extends { bucket: string }>(
  keys: string[],
  rows: T[],
  zero: (bucket: string) => T,
): T[] {
  const byKey = new Map(rows.map((r) => [r.bucket, r]));
  return keys.map((k) => byKey.get(k) ?? zero(k));
}

/* ------------------------------------------------------------------ */
/* SQL fragments built ONLY from constants (never from request input)  */
/* ------------------------------------------------------------------ */

/** Minutes added to stored order dates to get Bangladesh time, from the
 * server's own clock: 0 on a server in Bangladesh time, 360 on a UTC server.
 * `localOffset` is Date#getTimezoneOffset() (UTC = 0, Dhaka = -360).
 * Bangladesh has no daylight saving; a server in a zone that has it would be
 * off by an hour for part of the year, so keep servers on UTC or Dhaka. */
export function orderTimeOffsetMinutes(localOffset = new Date().getTimezoneOffset()): number {
  const minutes = 360 + localOffset;
  if (!Number.isInteger(minutes) || minutes < -720 || minutes > 1440) {
    throw new Error(`unexpected server time-zone offset: ${localOffset}`);
  }
  return minutes;
}

/** A stored order date column as Bangladesh wall-clock time. */
export const orderTimeSql = (column: string, offsetMinutes: number): string => {
  if (!/^[a-z_]+\."[A-Za-z_]+"$/.test(column)) throw new Error(`bad column ${column}`);
  if (!Number.isInteger(offsetMinutes)) throw new Error('offset must be an integer');
  return offsetMinutes === 0
    ? column
    : `(${column} + interval '${offsetMinutes} minutes')`;
};

/** SQL bucket key of a Bangladesh wall-clock timestamp expression. Weeks
 * start on Saturday: shifting by two days makes Saturday land on Monday,
 * which date_trunc('week') understands. */
export const bucketSql = (expr: string, groupBy: GroupBy): string => {
  switch (groupBy) {
    case 'day':
      return `to_char(${expr}, 'YYYY-MM-DD')`;
    case 'week':
      return `to_char(date_trunc('week', ${expr} + interval '2 days') - interval '2 days', 'YYYY-MM-DD')`;
    case 'month':
      return `to_char(${expr}, 'YYYY-MM')`;
    default:
      throw new Error(`bad groupBy ${groupBy}`);
  }
};

/** A status name as compared everywhere in the app (isFinalStatusName):
 * lower case, "_" and "-" as spaces, single spaces. */
export const normalizeStatus = (name: unknown): string =>
  String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');

export const CANCELLED_NAMES = ['cancelled', 'canceled'];
export const RETURNED_NAMES = ['returned', 'product returned'];

export type OrderState = 'cancelled' | 'returned' | 'active';

/** What an order counts as in reports. Cancelled and Returned orders are
 * not sales (same rule as the dashboard). The dates are a second signal:
 * the app always sets the status together with them. */
export const orderStateOf = (o: {
  statusName?: string | null;
  cancelDate?: unknown;
  returnDate?: unknown;
}): OrderState => {
  const s = normalizeStatus(o.statusName);
  if (CANCELLED_NAMES.includes(s)) return 'cancelled';
  if (RETURNED_NAMES.includes(s)) return 'returned';
  if (o.cancelDate) return 'cancelled';
  if (o.returnDate) return 'returned';
  return 'active';
};

const sqlList = (names: string[]) => names.map((n) => `'${n}'`).join(', ');

/** orderStateOf in SQL. `h` = "buying-history", `ds` = "delivery-status". */
export const orderStateSql = (h = 'h', ds = 'ds'): string => {
  const norm = `regexp_replace(regexp_replace(lower(trim(coalesce(${ds}.name, ''))), '[_-]+', ' ', 'g'), '\\s+', ' ', 'g')`;
  return `(CASE
    WHEN ${norm} IN (${sqlList(CANCELLED_NAMES)}) THEN 'cancelled'
    WHEN ${norm} IN (${sqlList(RETURNED_NAMES)}) THEN 'returned'
    WHEN ${h}."cancelDate" IS NOT NULL THEN 'cancelled'
    WHEN ${h}."returnDate" IS NOT NULL THEN 'returned'
    ELSE 'active' END)`;
};

/** Delivered: the delivered step is ticked or the status says so. */
export const deliveredSql = (h = 'h', ds = 'ds'): string =>
  `(${h}."deliveredDate" IS NOT NULL OR lower(trim(coalesce(${ds}.name, ''))) = 'delivered')`;

/* ------------------------------------------------------------------ */
/* Customers                                                           */
/* ------------------------------------------------------------------ */

/** Synthetic guest emails: guest-<uuid>@tahamsbd.com and the older
 * guest<ts><rand>@tahamsbd.com (utils/guestCustomer.js). */
export const GUEST_EMAIL_RE = /^guest[-0-9a-z]*@tahamsbd\.com$/i;
export const GUEST_EMAIL_SQL_RE = '^guest[-0-9a-z]*@tahamsbd\\.com$';

export const isGuestEmail = (email: unknown): boolean =>
  !email || GUEST_EMAIL_RE.test(String(email).trim());

/** A Bangladeshi mobile as 01XXXXXXXXX, whatever spaces, dashes or +88 /
 * 88 prefix it was typed with. Anything else: its digits (or null). */
export const phoneKey = (phone: unknown): string | null => {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length >= 10 && /^(?:880|88|0)?1\d{9}$/.test(digits)) {
    return `0${digits.slice(-10)}`;
  }
  return digits;
};

/** phoneKey in SQL (must give the same answer). */
export const phoneKeySql = (col: string): string => {
  const d = `regexp_replace(coalesce(${col}, ''), '\\D', '', 'g')`;
  return `(CASE
    WHEN ${d} = '' THEN NULL
    WHEN ${d} ~ '^(880|88|0)?1[0-9]{9}$' THEN '0' || right(${d}, 10)
    ELSE ${d} END)`;
};

/** 01712345678 -> 017••••5678. Short numbers keep only their last 2. */
export const maskPhone = (phone: unknown): string | null => {
  const p = String(phone ?? '');
  if (!p) return null;
  if (p.length >= 9) return `${p.slice(0, 3)}••••${p.slice(-4)}`;
  return `${'•'.repeat(Math.max(0, p.length - 2))}${p.slice(-2)}`;
};

/* ------------------------------------------------------------------ */
/* Paging, thresholds, sorting                                          */
/* ------------------------------------------------------------------ */

export interface Paging {
  page: number;
  pageSize: number;
  offset: number;
}

export function parseIntParam(
  raw: unknown,
  name: string,
  { def, min, max }: { def: number; min: number; max: number },
): number {
  if (raw === undefined || raw === '') return def;
  const s = String(raw);
  if (!/^\d{1,9}$/.test(s)) throw bad(`${name} must be a whole number.`);
  const n = Number(s);
  if (n < min || n > max) throw bad(`${name} must be between ${min} and ${max}.`);
  return n;
}

export function parsePaging(query: Record<string, unknown>, canExport: boolean): Paging {
  const page = parseIntParam(query?.page, 'page', { def: 1, min: 1, max: 100000 });
  const pageSize = parseIntParam(query?.pageSize, 'pageSize', {
    def: DEFAULT_PAGE_SIZE,
    min: 1,
    max: canExport ? MAX_EXPORT_PAGE_SIZE : MAX_PAGE_SIZE,
  });
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** One of the allowed values or the default; anything else is refused.
 * Used for sort keys, so only whitelisted SQL ever reaches a query. */
export function pickOne<T extends string>(raw: unknown, name: string, allowed: readonly T[], def: T): T {
  if (raw === undefined || raw === '') return def;
  if (typeof raw !== 'string' || !(allowed as readonly string[]).includes(raw)) {
    throw bad(`${name} must be one of: ${allowed.join(', ')}.`);
  }
  return raw as T;
}

/** Text search: trimmed, at most 80 characters, LIKE wildcards escaped. */
export const likePattern = (raw: unknown): string | null => {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw bad('q must be text.');
  const q = raw.trim().slice(0, 80);
  if (!q) return null;
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
};

/* ------------------------------------------------------------------ */
/* Numbers                                                             */
/* ------------------------------------------------------------------ */

export const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Number or null (SQL NULL / not computable stays null, never 0). */
export const numOrNull = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null;

/** part / whole, rounded to 4 places; null when whole is 0. */
export const ratio = (part: number, whole: number): number | null =>
  whole > 0 ? Math.round((part / whole) * 10000) / 10000 : null;

/** Hours, one decimal. */
export const hours1 = (v: unknown): number | null => {
  const n = numOrNull(v);
  return n === null ? null : Math.round(n * 10) / 10;
};
