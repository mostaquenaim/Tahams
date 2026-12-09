// The site menu (docs/MENU.md): pure rules, no database. Unit tests in
// menu-rules.spec.ts.
//
//   top row:  menu groups and series without a group, by serial
//   group  -> its series (by serial)
//   series -> its categories (enabled ones, by id)
//   category -> its product types, under its labels when it has any

export class MenuInputError extends Error {}

export const NAME_MAX = 40;
export const LABELS_PER_CATEGORY_MAX = 12;
export const ALIASES_MAX = 20;

// Trim and keep one space between words.
const tidy = (value: string) => value.trim().replace(/\s+/g, ' ');

/** A group, series or label name: text, 1-40 characters. */
export function parseName(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new MenuInputError(`The ${what} name must be text.`);
  const name = tidy(value);
  if (!name) throw new MenuInputError(`Enter a ${what} name.`);
  if ([...name].length > NAME_MAX) {
    throw new MenuInputError(`The ${what} name can be at most ${NAME_MAX} characters.`);
  }
  return name;
}

/** Names are compared ignoring capitals and extra spaces. */
export const nameKey = (name: string) => tidy(String(name ?? '')).toLowerCase();

/**
 * "Winter 26" -> "winter-26", "Lumina by Tahams" -> "lumina-by-tahams".
 * Same as the storefront's slugify (utils/catalog.js): keep these equal.
 */
export const slugify = (name: unknown) =>
  String(name ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');

/**
 * The slug a series had before slugs were stored: the storefront worked it
 * out from the name, with "men-"/"women-" in front for a series that exists
 * once per gender ("men-adults"). Used once, to fill the new column.
 */
export function legacySeriesSlug(series: {
  name: string;
  isGenderVaried?: boolean;
  isForMen?: boolean;
  isForWomen?: boolean;
}): string {
  const slug = slugify(series.name);
  if (series.isGenderVaried && series.isForMen !== series.isForWomen) {
    return `${series.isForMen ? 'men' : 'women'}-${slug}`;
  }
  return slug;
}

/**
 * First free slug: base, else "<prefix>-<base>" (prefix: the group's slug),
 * else base-2, base-3, ... `taken` holds every slug in use (series and
 * groups), the thing being renamed excluded.
 */
export function freeSlug(base: string, taken: Set<string>, prefix?: string | null): string {
  const root = base || 'menu';
  if (!taken.has(root)) return root;
  if (prefix) {
    const prefixed = `${prefix}-${root}`;
    if (!taken.has(prefixed)) return prefixed;
  }
  for (let n = 2; ; n++) {
    const candidate = `${root}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Aliases after a slug change: the old slug kept, the new one dropped. */
export function nextAliases(aliases: string[] | null | undefined, oldSlug: string | null, newSlug: string): string[] {
  const list = [...(aliases || [])];
  if (oldSlug && oldSlug !== newSlug) list.unshift(oldSlug);
  const seen = new Set<string>();
  return list
    .filter((a) => a && a !== newSlug && !seen.has(a) && (seen.add(a), true))
    .slice(0, ALIASES_MAX);
}

/* ------------------------------------------------------------------ */
/* Labels                                                              */
/* ------------------------------------------------------------------ */

export interface LabelRow {
  id: number;
  subCategoryId: number;
  name: string;
  sortOrder: number;
  isDefault: boolean;
}

export interface TypeRow {
  id: number;
  name: string;
  categoryId: number | null;
  navLabelId: number | null;
}

export interface Section {
  label: string | null; // null: a category without labels
  labelId: number | null;
  types: { id: number; name: string }[];
}

const byName = (a: { name: string; id: number }, b: { name: string; id: number }) =>
  a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id - b.id;

export const labelOrder = (a: LabelRow, b: LabelRow) => a.sortOrder - b.sortOrder || a.id - b.id;

/**
 * Which label a type is listed under: its own label if that belongs to the
 * type's category, else the category's default. null when the category has
 * no labels.
 */
export function effectiveLabelId(type: TypeRow, labels: LabelRow[]): number | null {
  const own = labels.filter((l) => l.subCategoryId === type.categoryId);
  if (own.length === 0) return null;
  if (type.navLabelId != null && own.some((l) => l.id === type.navLabelId)) return type.navLabelId;
  const fallback = own.find((l) => l.isDefault) ?? [...own].sort(labelOrder)[0];
  return fallback.id;
}

/**
 * A category's product types as the menu shows them: one unnamed section
 * (no labels), or one section per label in label order, types A-Z, empty
 * labels left out.
 */
export function buildSections(categoryId: number, labels: LabelRow[], types: TypeRow[]): Section[] {
  const own = labels.filter((l) => l.subCategoryId === categoryId).sort(labelOrder);
  const mine = types.filter((t) => t.categoryId === categoryId);
  const pick = (t: TypeRow) => ({ id: t.id, name: t.name });
  if (own.length === 0) {
    return [{ label: null, labelId: null, types: [...mine].sort(byName).map(pick) }];
  }
  return own
    .map((label) => ({
      label: label.name,
      labelId: label.id,
      types: mine
        .filter((t) => effectiveLabelId(t, own) === label.id)
        .sort(byName)
        .map(pick),
    }))
    .filter((s) => s.types.length > 0);
}

/** 409 text for deleting a label, or null when it may go. */
export function labelDeleteBlocker(label: LabelRow, siblings: LabelRow[]): string | null {
  const others = siblings.filter((l) => l.id !== label.id && l.subCategoryId === label.subCategoryId);
  if (label.isDefault && others.length > 0) {
    return `"${label.name}" is the default label. Make another label the default first, then delete it.`;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Menu order                                                          */
/* ------------------------------------------------------------------ */

export interface OrderInput {
  top: { type: 'group' | 'series'; id: number }[];
  groups: { id: number; series: number[] }[];
}

const isId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

/** The body of "save menu order", shape-checked. */
export function parseOrder(body: unknown): OrderInput {
  const bad = () => new MenuInputError('The menu order is not in the expected form.');
  const b = body as any;
  if (!b || typeof b !== 'object' || !Array.isArray(b.top) || !Array.isArray(b.groups)) throw bad();
  const keys = Object.keys(b);
  if (keys.some((k) => k !== 'top' && k !== 'groups')) throw bad();
  const top = b.top.map((item: any) => {
    if (!item || (item.type !== 'group' && item.type !== 'series') || !isId(item.id)) throw bad();
    if (Object.keys(item).some((k) => k !== 'type' && k !== 'id')) throw bad();
    return { type: item.type, id: item.id };
  });
  const groups = b.groups.map((g: any) => {
    if (!g || !isId(g.id) || !Array.isArray(g.series) || !g.series.every(isId)) throw bad();
    if (Object.keys(g).some((k) => k !== 'id' && k !== 'series')) throw bad();
    return { id: g.id, series: [...g.series] };
  });
  return { top, groups };
}

/**
 * Checks a full new menu order against what exists now: every group and
 * every series without a group exactly once in `top`, and each group's
 * series exactly once in its list. Anything else means the page was out of
 * date: returns the message to show, or null when it matches.
 */
export function orderMismatch(
  input: OrderInput,
  groups: { id: number }[],
  series: { id: number; navGroupId: number | null }[],
): string | null {
  const stale = 'The menu changed since this page was opened. Reload the page and try again.';
  const seen = new Set<string>();
  for (const item of input.top) {
    const key = `${item.type}:${item.id}`;
    if (seen.has(key)) return stale;
    seen.add(key);
  }
  const wantTop = new Set([
    ...groups.map((g) => `group:${g.id}`),
    ...series.filter((s) => s.navGroupId == null).map((s) => `series:${s.id}`),
  ]);
  if (seen.size !== wantTop.size || [...seen].some((k) => !wantTop.has(k))) return stale;

  const listed = new Map<number, number[]>();
  for (const g of input.groups) {
    if (listed.has(g.id)) return stale;
    listed.set(g.id, g.series);
  }
  for (const g of groups) {
    const want = series.filter((s) => s.navGroupId === g.id).map((s) => s.id);
    const got = listed.get(g.id) ?? [];
    if (got.length !== want.length || new Set(got).size !== got.length || got.some((id) => !want.includes(id))) {
      return stale;
    }
    listed.delete(g.id);
  }
  if (listed.size > 0) return stale;
  return null;
}
