import type { Locator, Page } from 'playwright';
import { DomToolkitError } from './errors.js';
import { FORM_TIMEOUT_MS, fillVerified, resolveVisible, valuesMatch } from './fields.js';
import { NOOP_LOGGER, type ActionOpts } from './types.js';
import { ensureInteractiveAndClick, raceAbort, typeIntoLocator } from './utils.js';
import { isControlVisuallyReady } from './visibility.js';

/** A date format made of `DD`, `MM`, `YYYY` tokens and one separator, e.g. `DD/MM/YYYY`. */
export interface DateFormat {
  order: ReadonlyArray<'DD' | 'MM' | 'YYYY'>;
  separator: string;
  /** Canonical spelling, e.g. `DD/MM/YYYY`. */
  pattern: string;
}

const FORMAT_RE = /\b(DD|MM|YYYY)([/.\-])(DD|MM|YYYY)\2(DD|MM|YYYY)\b/i;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const TOGGLE_SELECTOR =
  'mat-datepicker-toggle button, button.mat-datepicker-toggle, button[aria-label*="calendar" i]';
const CALENDAR = 'mat-calendar, .mat-calendar';
const PERIOD_BUTTON = '.mat-calendar-period-button';
const PREV_BUTTON = '.mat-calendar-previous-button';
const NEXT_BUTTON = '.mat-calendar-next-button';
const BODY_CELL = '.mat-calendar-body-cell';
const MULTI_YEAR_VIEW = 'mat-multi-year-view';
const YEAR_VIEW = 'mat-year-view';
const MONTH_VIEW = 'mat-month-view';
const MAX_YEAR_PAGES = 20;
const DATEPICKER_POPUP = 'ngb-datepicker, bs-datepicker-container, .bs-datepicker, .mat-datepicker-content';

async function dismissDatepickerPopup(page: Page, input: Locator, signal?: AbortSignal): Promise<void> {
  if (typeof page.keyboard?.press === 'function') {
    await raceAbort(page.keyboard.press('Escape'), signal).catch(() => undefined);
  }
  await raceAbort(input.blur(), signal).catch(() => undefined);
  const popup = page.locator(DATEPICKER_POPUP).first();
  if (await popup.isVisible().catch(() => false)) {
    if (typeof page.mouse?.click === 'function') {
      await raceAbort(page.mouse.click(5, 5), signal).catch(() => undefined);
    }
  }
}

/** Detects a date format in attribute/hint text (`placeholder`, `data-format`, `aria-label`); `null` if absent. */
export function detectDateFormat(text: string | null | undefined): DateFormat | null {
  if (text === null || text === undefined) return null;
  const m = FORMAT_RE.exec(text);
  if (!m) return null;
  const order = [m[1], m[3], m[4]].map((t) => (t ?? '').toUpperCase()) as Array<'DD' | 'MM' | 'YYYY'>;
  if (new Set(order).size !== 3) return null;
  const separator = m[2] ?? '/';
  return { order, separator, pattern: order.join(separator) };
}

export interface IsoParts {
  year: number;
  month: number;
  day: number;
}

/** Parses a strict calendar date `YYYY-MM-DD`; `null` if invalid. */
export function parseIsoDate(iso: string): IsoParts | null {
  const m = ISO_RE.exec(iso.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { year, month, day };
}

export function formatDate(parts: IsoParts, format: DateFormat): string {
  const tokens: Record<'DD' | 'MM' | 'YYYY', string> = {
    DD: String(parts.day).padStart(2, '0'),
    MM: String(parts.month).padStart(2, '0'),
    YYYY: String(parts.year).padStart(4, '0'),
  };
  return format.order.map((t) => tokens[t]).join(format.separator);
}

function looksLikeSelector(value: string): boolean {
  return /^[a-z-]+\[|^[#.[]|^(input|textarea|mat-)/i.test(value.trim());
}

async function resolveDateInput(page: Page, labelOrSelector: string, opts: ActionOpts): Promise<Locator> {
  const timeout = opts.timeoutMs ?? FORM_TIMEOUT_MS;
  const candidates: string[] = looksLikeSelector(labelOrSelector)
    ? [labelOrSelector]
    : [
        `input[placeholder="${labelOrSelector}" i]`,
        `input[aria-label="${labelOrSelector}" i]`,
        `mat-form-field:has(mat-label:text-is("${labelOrSelector}")) input`,
        `mat-form-field:has(label:text-is("${labelOrSelector}")) input`,
      ];
  const found = await resolveVisible(page, candidates, timeout, opts.signal);
  if (found) return found;
  if (!looksLikeSelector(labelOrSelector)) {
    const byLabel = page.getByLabel(labelOrSelector, { exact: true }).first();
    if (await byLabel.isVisible().catch(() => false)) return byLabel;
  }
  throw new DomToolkitError('NOT_FOUND', `Date field "${labelOrSelector}" not found`, {
    details: { field: labelOrSelector, reason: 'not_found' },
  });
}

interface DateFieldInfo {
  readonly: boolean;
  isNgbDatepicker: boolean;
  formatHints: string[];
}

const NGB_DEFAULT_FORMAT: DateFormat = {
  order: ['DD', 'MM', 'YYYY'],
  separator: '/',
  pattern: 'DD/MM/YYYY',
};

async function readFieldInfo(input: Locator, signal?: AbortSignal): Promise<DateFieldInfo> {
  return raceAbort(
    input.evaluate((el) => {
      const field = el.closest('mat-form-field, .mat-form-field, .mat-mdc-form-field');
      const hint = field?.querySelector('mat-hint, .mat-hint, .mat-mdc-form-field-hint');
      const hints = [
        el.getAttribute('data-display-format'),
        el.getAttribute('data-format'),
        el.getAttribute('placeholder'),
        el.getAttribute('aria-label'),
        hint?.textContent ?? null,
      ].filter((h): h is string => h !== null && h.trim() !== '');
      return {
        readonly: (el as HTMLInputElement).readOnly || el.getAttribute('aria-readonly') === 'true',
        isNgbDatepicker: el.hasAttribute('ngbdatepicker'),
        formatHints: hints,
      };
    }),
    signal,
  );
}

async function findToggle(input: Locator): Promise<Locator | null> {
  const field = input.locator(
    'xpath=ancestor::*[self::mat-form-field or contains(concat(" ", normalize-space(@class), " "), " mat-form-field ")][1]',
  );
  if ((await field.count().catch(() => 0)) === 0) return null;
  const toggle = field.locator(TOGGLE_SELECTOR).first();
  return (await toggle.count().catch(() => 0)) > 0 ? toggle : null;
}

async function openCalendar(page: Page, toggle: Locator, signal?: AbortSignal): Promise<Locator> {
  await ensureInteractiveAndClick(toggle, { signal });
  const calendar = page.locator(CALENDAR).last();
  await raceAbort(calendar.waitFor({ state: 'visible', timeout: 5_000 }), signal);
  return calendar;
}

async function closeCalendar(page: Page): Promise<void> {
  await page.keyboard.press('Escape').catch(() => undefined);
  await page
    .locator(CALENDAR)
    .last()
    .waitFor({ state: 'hidden', timeout: 2_000 })
    .catch(() => undefined);
}

async function cellTexts(calendar: Locator): Promise<string[]> {
  return calendar
    .locator(BODY_CELL)
    .evaluateAll((nodes) => nodes.map((n) => (n.textContent ?? '').replace(/\s+/g, ' ').trim()));
}

async function clickCell(calendar: Locator, index: number, what: string, signal?: AbortSignal): Promise<void> {
  const cell = calendar.locator(BODY_CELL).nth(index);
  const disabled = await cell.evaluate(
    (el) =>
      el.getAttribute('aria-disabled') === 'true' ||
      el.classList.contains('mat-calendar-body-disabled') ||
      (el as HTMLButtonElement).disabled === true,
  );
  if (disabled) {
    throw new DomToolkitError('DATE_DISABLED', `Datepicker ${what} is disabled`, {
      details: { reason: 'date_disabled', what },
    });
  }
  await ensureInteractiveAndClick(cell, { signal });
}

async function waitView(calendar: Locator, view: string, signal?: AbortSignal): Promise<void> {
  await raceAbort(calendar.locator(view).first().waitFor({ state: 'visible', timeout: 3_000 }), signal);
}

async function pickViaDatepicker(page: Page, toggle: Locator, parts: IsoParts, opts: ActionOpts): Promise<void> {
  const { signal } = opts;
  const calendar = await openCalendar(page, toggle, signal);
  try {
    if ((await calendar.locator(MULTI_YEAR_VIEW).count()) === 0) {
      await ensureInteractiveAndClick(calendar.locator(PERIOD_BUTTON).first(), { signal });
      await waitView(calendar, MULTI_YEAR_VIEW, signal);
    }

    const yearText = String(parts.year);
    let yearIdx = -1;
    for (let pageNo = 0; pageNo < MAX_YEAR_PAGES; pageNo += 1) {
      signal?.throwIfAborted();
      const years = await cellTexts(calendar);
      yearIdx = years.indexOf(yearText);
      if (yearIdx >= 0) break;
      const nums = years.map(Number).filter((n) => Number.isFinite(n));
      const min = Math.min(...nums);
      const button = parts.year < min ? PREV_BUTTON : NEXT_BUTTON;
      const nav = calendar.locator(button).first();
      if (nums.length === 0 || (await nav.isDisabled().catch(() => true))) break;
      await ensureInteractiveAndClick(nav, { signal });
      await raceAbort(page.waitForTimeout(40), signal);
    }
    if (yearIdx < 0) {
      throw new DomToolkitError('NO_MATCH', `Year ${yearText} is not selectable in the datepicker`, {
        details: { reason: 'year_not_found' },
      });
    }
    await clickCell(calendar, yearIdx, `year ${yearText}`, signal);
    await waitView(calendar, YEAR_VIEW, signal);

    const months = await cellTexts(calendar);
    const abbr = MONTHS[parts.month - 1] ?? '';
    let monthIdx = months.findIndex((t) => t.toUpperCase().startsWith(abbr));
    if (monthIdx < 0 && months.length === 12) monthIdx = parts.month - 1;
    if (monthIdx < 0) {
      throw new DomToolkitError('NO_MATCH', `Month ${parts.month} not found in the datepicker`, {
        details: { reason: 'month_not_found' },
      });
    }
    await clickCell(calendar, monthIdx, `month ${abbr}`, signal);
    await waitView(calendar, MONTH_VIEW, signal);

    const days = await cellTexts(calendar);
    const dayIdx = days.indexOf(String(parts.day));
    if (dayIdx < 0) {
      throw new DomToolkitError('NO_MATCH', `Day ${parts.day} not found in the datepicker`, {
        details: { reason: 'day_not_found' },
      });
    }
    await clickCell(calendar, dayIdx, `day ${parts.day}`, signal);
    await calendar.waitFor({ state: 'hidden', timeout: 3_000 }).catch(() => undefined);
  } catch (err) {
    await closeCalendar(page);
    throw err;
  }
}

async function readCalendarSelection(page: Page, toggle: Locator, signal?: AbortSignal): Promise<IsoParts | null> {
  const calendar = await openCalendar(page, toggle, signal);
  try {
    const period = ((await calendar.locator(PERIOD_BUTTON).first().textContent()) ?? '').toUpperCase();
    const pm = /([A-Z]{3})[A-Z]*\.?\s+(\d{4})/.exec(period);
    const selected = calendar.locator('.mat-calendar-body-selected, [aria-selected="true"], [aria-pressed="true"]');
    if (!pm || (await selected.count()) === 0) return null;
    const day = Number(((await selected.first().textContent()) ?? '').trim());
    const month = MONTHS.indexOf(pm[1] ?? '') + 1;
    if (month === 0 || !Number.isInteger(day)) return null;
    return { year: Number(pm[2]), month, day };
  } finally {
    await closeCalendar(page);
  }
}

/**
 * Fills a date field from an ISO `YYYY-MM-DD` date:
 * - Detects format from `data-display-format` / `data-format` / `placeholder` / `aria-label` / `mat-hint`.
 * - Readonly inputs (or inputs without format hints) navigate `mat-datepicker` (`multi-year` -> `year` -> `month` -> `day`).
 * - Editable inputs with known format use `fillVerified` and cross-check the calendar model if a toggle exists.
 */
export async function fillDate(
  page: Page,
  labelOrSelector: string,
  isoDate: string,
  opts: ActionOpts & { label?: string } = {},
): Promise<void> {
  const log = opts.log ?? NOOP_LOGGER;
  const { signal } = opts;
  const label = opts.label ?? labelOrSelector;
  const parts = parseIsoDate(isoDate);
  if (!parts) {
    throw new DomToolkitError('INVALID_INPUT', `Invalid ISO date for "${label}" (expected YYYY-MM-DD)`, {
      details: { field: label, reason: 'invalid_iso' },
    });
  }
  const input = await resolveDateInput(page, labelOrSelector, opts);
  const info = await readFieldInfo(input, signal);
  const detectedFormat = info.formatHints.map(detectDateFormat).find((f): f is DateFormat => f !== null) ?? null;
  const format = detectedFormat ?? (info.isNgbDatepicker ? NGB_DEFAULT_FORMAT : null);
  const toggle = await findToggle(input);

  if (info.readonly || format === null) {
    if (toggle === null) {
      throw new DomToolkitError(
        info.readonly ? 'NOT_READY' : 'INVALID_INPUT',
        info.readonly
          ? `Date field "${label}" is readonly and has no mat-datepicker`
          : 'Unknown date input format',
        { details: { field: label, reason: info.readonly ? 'readonly_no_picker' : 'unknown_format' } },
      );
    }
    log.info?.('Selecting date via mat-datepicker', { field: label, readonly: info.readonly });
    await pickViaDatepicker(page, toggle, parts, opts);
    const value = (await raceAbort(input.inputValue(), signal)).trim();
    if (value === '') {
      throw new DomToolkitError('APPLY_FAILED', `Datepicker did not set a value for "${label}"`, {
        details: { field: label },
      });
    }
    if (format !== null && value !== formatDate(parts, format)) {
      throw new DomToolkitError('VALIDATION', `Datepicker set an unexpected value for "${label}"`, {
        details: { field: label, format: format.pattern, reason: 'mismatch' },
      });
    }
    log.info?.('Date selected', { field: label });
    return;
  }

  const text = formatDate(parts, format);
  if (info.isNgbDatepicker) {
    if (!(await isControlVisuallyReady(input, { requireText: false }))) {
      throw new DomToolkitError('NOT_READY', `Field "${label}" is not visually ready (collapsed)`, {
        details: { field: label },
      });
    }
    // Masked ngbdatepicker inputs auto-insert separators as digits are typed; try digits-only first.
    const digits = text.replace(/\D/g, '');
    await typeIntoLocator(page, input, digits, { signal, timeoutMs: opts.timeoutMs });
    await dismissDatepickerPopup(page, input, signal);
    const actual = await raceAbort(input.inputValue(), signal);
    if (!valuesMatch(actual, text)) {
      await fillVerified(page, input, text, { ...opts, label });
      await dismissDatepickerPopup(page, input, signal);
    }
  } else {
    await fillVerified(page, input, text, { ...opts, label });
    await dismissDatepickerPopup(page, input, signal);
  }

  if (toggle !== null) {
    const selected = await readCalendarSelection(page, toggle, signal);
    if (selected === null) {
      log.warn?.('Could not read the datepicker selection back; relying on input value', { field: label });
    } else if (selected.year !== parts.year || selected.month !== parts.month || selected.day !== parts.day) {
      throw new DomToolkitError('VALIDATION', `Datepicker model disagrees with typed date for "${label}"`, {
        details: { field: label, format: format.pattern, reason: 'model_mismatch' },
      });
    }
  }
  log.info?.('Date typed', { field: label, format: format.pattern });
}
