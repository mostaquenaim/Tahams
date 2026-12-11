/* eslint-disable prettier/prettier */
// Pure rules for the home-page photo slider ("hero slides"): input checks.
// No database or Nest code here, so hero-slide-rules.spec.ts can test it all.
// The admin form mirrors these in the frontend's utils/heroSlideRules.js.
//
// What customers see: every slide that is on, in `position` order.

import { checkUrl, parseBoolean } from '../pop-ups/pop-up-rules';
import type { HeroButton } from 'src/Global/Entities/hero-slide.entity';

export const MAX_LIVE_SLIDES = 8;
export const MAX_BUTTONS = 2;
export const ALT_MAX = 160;
export const EYEBROW_MAX = 40;
export const HEADING_MAX = 80;
export const SUBHEADING_MAX = 180;
export const BUTTON_TEXT_MAX = 24;
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const TEXT_POSITIONS = ['left', 'center', 'right'] as const;
export const TEXT_COLOURS = ['light', 'dark'] as const;

export type HeroSlideInput = {
  alt: string;
  eyebrow: string | null;
  heading: string | null;
  subheading: string | null;
  buttons: HeroButton[];
  slideUrl: string | null;
  textPosition: (typeof TEXT_POSITIONS)[number];
  textColour: (typeof TEXT_COLOURS)[number];
  enabled: boolean;
};

export type SlideProblems = Partial<
  Record<
    | 'alt' | 'eyebrow' | 'heading' | 'subheading' | 'buttons' | 'slideUrl'
    | 'textPosition' | 'textColour' | 'enabled' | 'version'
    | 'desktopImage' | 'mobileImage' | 'removeMobileImage' | 'ids' | 'body',
    string
  >
>;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

// Trims, folds runs of spaces, checks length. Empty -> null when optional.
export function checkText(
  raw: unknown,
  label: string,
  max: number,
  required: boolean,
): { value?: string | null; problem?: string } {
  if (raw === undefined || raw === null || raw === '') {
    return required ? { problem: `${label} is required.` } : { value: null };
  }
  if (typeof raw !== 'string') return { problem: `${label} must be text.` };
  const value = raw.trim().replace(/\s+/g, ' ');
  if (!value) return required ? { problem: `${label} is required.` } : { value: null };
  if (value.length > max) return { problem: `${label} must be at most ${max} characters.` };
  if (CONTROL_CHARS.test(value)) return { problem: `${label} contains characters that are not allowed.` };
  return { value };
}

// Buttons arrive as a JSON array (multipart forms carry only text):
// [{ "text": "Shop now", "url": "/categories/men" }, ...]
export function checkButtons(raw: unknown): { value?: HeroButton[]; problem?: string } {
  if (raw === undefined || raw === null || raw === '') return { value: [] };
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return { problem: 'Buttons could not be read. Reload the page and try again.' };
    }
  }
  if (!Array.isArray(list)) return { problem: 'Buttons could not be read. Reload the page and try again.' };
  if (list.length > MAX_BUTTONS) return { problem: `A slide can have at most ${MAX_BUTTONS} buttons.` };

  const value: HeroButton[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const n = list.length > 1 ? ` ${i + 1}` : '';
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { problem: `Button${n} could not be read.` };
    }
    const extra = Object.keys(item).filter((k) => k !== 'text' && k !== 'url');
    if (extra.length) return { problem: `Button${n} has unknown field(s): ${extra.join(', ')}.` };
    const text = checkText((item as any).text, `Button${n} text`, BUTTON_TEXT_MAX, true);
    if (text.problem) return { problem: text.problem };
    const url = checkUrl((item as any).url);
    if (url.problem) return { problem: `Button${n} link: ${url.problem}` };
    if (!url.value) return { problem: `Button${n} needs a link.` };
    value.push({ text: text.value!, url: url.value });
  }
  return { value };
}

const FORM_FIELDS = [
  'alt', 'eyebrow', 'heading', 'subheading', 'buttons', 'slideUrl',
  'textPosition', 'textColour', 'enabled',
] as const;

// Checks a full create/edit form. `version` and `removeMobileImage` are
// checked by the caller (edits only). Problems are keyed by field so the
// admin form can show each one next to its input.
export function checkSlideInput(
  body: unknown,
  allowedExtra: string[] = [],
): { value?: HeroSlideInput; problems: SlideProblems } {
  const problems: SlideProblems = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { problems: { body: 'Send the slide fields.' } };
  }
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter(
    (k) => !(FORM_FIELDS as readonly string[]).includes(k) && !allowedExtra.includes(k),
  );
  if (unknown.length) problems.body = `Unknown field(s): ${unknown.join(', ')}.`;

  const alt = checkText(b.alt, 'Photo description', ALT_MAX, true);
  if (alt.problem) problems.alt = alt.problem;
  const eyebrow = checkText(b.eyebrow, 'Small top line', EYEBROW_MAX, false);
  if (eyebrow.problem) problems.eyebrow = eyebrow.problem;
  const heading = checkText(b.heading, 'Heading', HEADING_MAX, false);
  if (heading.problem) problems.heading = heading.problem;
  const subheading = checkText(b.subheading, 'Subheading', SUBHEADING_MAX, false);
  if (subheading.problem) problems.subheading = subheading.problem;

  const buttons = checkButtons(b.buttons);
  if (buttons.problem) problems.buttons = buttons.problem;

  const slideUrl = checkUrl(b.slideUrl);
  if (slideUrl.problem) problems.slideUrl = slideUrl.problem;
  else if (slideUrl.value && buttons.value?.length) {
    problems.slideUrl = 'Use buttons or a whole-slide link, not both. Clear one of them.';
  }

  const textPosition = b.textPosition === undefined || b.textPosition === '' ? 'left' : b.textPosition;
  if (!(TEXT_POSITIONS as readonly unknown[]).includes(textPosition)) {
    problems.textPosition = 'Choose left, centre or right for the text.';
  }
  const textColour = b.textColour === undefined || b.textColour === '' ? 'light' : b.textColour;
  if (!(TEXT_COLOURS as readonly unknown[]).includes(textColour)) {
    problems.textColour = 'Choose light or dark text.';
  }

  const enabled = parseBoolean(b.enabled);
  if (enabled === null) problems.enabled = 'Choose whether the slide is on or off.';

  if (Object.keys(problems).length) return { problems };
  return {
    value: {
      alt: alt.value!,
      eyebrow: eyebrow.value ?? null,
      heading: heading.value ?? null,
      subheading: subheading.value ?? null,
      buttons: buttons.value!,
      slideUrl: slideUrl.value ?? null,
      textPosition: textPosition as HeroSlideInput['textPosition'],
      textColour: textColour as HeroSlideInput['textColour'],
      enabled: enabled!,
    },
    problems,
  };
}

// The new order: every slide id exactly once.
export function checkOrder(raw: unknown, existingIds: number[]): { value?: number[]; problem?: string } {
  const list = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as any).ids : undefined;
  if (!Array.isArray(list) || !list.every((x) => Number.isSafeInteger(x) && x > 0)) {
    return { problem: 'Send ids: the slide ids in their new order.' };
  }
  const extra = Object.keys(raw as object).filter((k) => k !== 'ids');
  if (extra.length) return { problem: `Unknown field(s): ${extra.join(', ')}.` };
  const sent = new Set<number>(list);
  const existing = new Set(existingIds);
  if (
    sent.size !== list.length ||
    sent.size !== existing.size ||
    [...sent].some((id) => !existing.has(id))
  ) {
    return { problem: 'The slides changed since you opened this page (maybe in another tab). Reload and try again.' };
  }
  return { value: list };
}

export const firstSlideProblem = (problems: SlideProblems): string =>
  Object.values(problems).find(Boolean) || 'Invalid slide.';
