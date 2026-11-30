import type { Locator, Page } from 'playwright';
import { DomToolkitError } from './errors.js';
import { FORM_TIMEOUT_MS, fillVerified, resolveVisible } from './fields.js';
import { NOOP_LOGGER, type ActionOpts, type SelectMatchMode } from './types.js';
import { cleanText, ensureInteractiveAndClick, raceAbort, typeIntoLocator } from './utils.js';

export const DEFAULT_OVERLAY_OPTIONS =
  '.cdk-overlay-container mat-option, .cdk-overlay-pane mat-option, .cdk-overlay-pane .mat-mdc-option, .cdk-overlay-pane [role="option"]';

export const DEFAULT_AUTOCOMPLETE_BOX =
  '.cdk-overlay-pane input.autocomplete-search-box, .autocomplete-search-box, .cdk-overlay-pane input[type="search"], input[name*="autocomplete" i], input[placeholder*="Search" i]';

export const DEFAULT_LOADING_OVERLAY =
  '.ngx-overlay.loading-foreground, .ngx-overlay, .mat-progress-spinner, .mat-mdc-progress-spinner';

export interface SelectOpts extends ActionOpts {
  /** `strict` (default): ambiguity without exact match errors; `first`: first match; `random`: random valid option. */
  matchMode?: SelectMatchMode;
  label?: string;
  /** Option texts to exclude during `random` selection. */
  excludeTexts?: ReadonlySet<string>;
  /** When true, return the already-selected non-placeholder value if it satisfies `pattern` without opening the dropdown. */
  skipIfAlreadySelected?: boolean;
  /** Optional selector for loading overlays blocking select interaction. */
  loadingOverlaySelector?: string;
}

export interface OptionInfo {
  text: string;
  disabled: boolean;
}

export type OptionMatch =
  | { kind: 'chosen'; index: number; candidates: string[] }
  | { kind: 'none'; candidates: string[] }
  | { kind: 'ambiguous'; candidates: string[] };

export interface IndexedOption extends OptionInfo {
  index: number;
}

/** Returns true for empty strings and placeholder options (`Select your...`, `Choose your...`, `--Select--`). */
export function isPlaceholderOption(text: string): boolean {
  const t = cleanText(text).toLowerCase();
  if (t === '') return true;
  if (t === '--select--' || t === '-- select --' || t === 'select') return true;
  if (t.startsWith('select your') || t.startsWith('choose your')) return true;
  return false;
}

/** Splits a CSV keyword pattern (`"Pro, Enterprise"`) into trimmed non-empty keywords. */
export function parseKeywords(pattern: string): string[] {
  return pattern
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

/**
 * Filters real, selectable options (non-empty, non-disabled, non-placeholder),
 * optionally narrowed by CSV keywords and/or an exclusion set.
 */
export function filterValidOptions(
  options: readonly OptionInfo[],
  keywordPattern = '',
  excludeTexts?: ReadonlySet<string>,
): IndexedOption[] {
  const valid: IndexedOption[] = [];
  options.forEach((opt, index) => {
    if (opt.disabled) return;
    if (isPlaceholderOption(opt.text)) return;
    if (excludeTexts?.has(opt.text)) return;
    valid.push({ ...opt, index });
  });
  const keywords = parseKeywords(keywordPattern).map((k) => k.toLowerCase());
  if (keywords.length === 0) return valid;
  return valid.filter((opt) => {
    const lower = opt.text.toLowerCase();
    return keywords.some((kw) => lower.includes(kw));
  });
}

/**
 * Pure matcher: OR over CSV keywords, case-insensitive substring. Disabled options never match.
 * `strict` with >1 match picks the single option whose text equals one keyword exactly, else ambiguous.
 */
export function matchOptions(
  options: readonly OptionInfo[],
  pattern: string,
  matchMode: SelectMatchMode = 'strict',
): OptionMatch {
  const keywords = parseKeywords(pattern).map((k) => k.toLowerCase());
  const matched: number[] = [];
  options.forEach((opt, i) => {
    if (opt.disabled) return;
    const text = opt.text.toLowerCase();
    if (keywords.some((kw) => text.includes(kw))) matched.push(i);
  });
  const candidates = matched.map((i) => options[i]?.text ?? '');
  if (matched.length === 0) return { kind: 'none', candidates: [] };
  if (matched.length === 1 || matchMode === 'first') {
    return { kind: 'chosen', index: matched[0] ?? 0, candidates };
  }
  const exact = matched.filter((i) => keywords.includes((options[i]?.text ?? '').toLowerCase()));
  if (exact.length === 1) return { kind: 'chosen', index: exact[0] ?? 0, candidates };
  return { kind: 'ambiguous', candidates };
}

/** Indices of options matching a dial code given as `+974`, `974`, or `Qatar (+974)`. */
export function findDialOptions(options: readonly OptionInfo[], raw: string): number[] {
  const digits = raw.replace(/\D/g, '');
  if (digits === '') return [];
  const re = new RegExp(`(^|[^\\d])\\+\\s?${digits}(?!\\d)`);
  const out: number[] = [];
  options.forEach((opt, i) => {
    if (opt.disabled) return;
    const compact = opt.text.replace(/\s+/g, '');
    if (opt.text.includes(`(+${digits})`) || re.test(opt.text) || compact === digits) out.push(i);
  });
  return out;
}

async function readOverlayOptions(page: Page, signal?: AbortSignal): Promise<OptionInfo[]> {
  return raceAbort(
    page.locator(DEFAULT_OVERLAY_OPTIONS).evaluateAll((nodes) =>
      nodes.map((n) => ({
        text: (n.textContent ?? '').replace(/\s+/g, ' ').trim(),
        disabled:
          n.getAttribute('aria-disabled') === 'true' ||
          n.classList.contains('mat-option-disabled') ||
          n.classList.contains('mat-mdc-option-disabled'),
      })),
    ),
    signal,
  );
}

async function closeOverlay(page: Page): Promise<void> {
  await page.keyboard.press('Escape').catch(() => undefined);
  await page
    .locator(DEFAULT_OVERLAY_OPTIONS)
    .first()
    .waitFor({ state: 'hidden', timeout: 2_000 })
    .catch(() => undefined);
}

async function waitOptions(page: Page, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  try {
    await raceAbort(
      page.locator(DEFAULT_OVERLAY_OPTIONS).first().waitFor({ state: 'visible', timeout: timeoutMs }),
      signal,
    );
    return true;
  } catch (err) {
    if (signal?.aborted === true) throw err;
    return false;
  }
}

const TYPEAHEAD_OPTION_THRESHOLD = 10;

function normalizeSelectOpts(pattern: string, opts: SelectOpts): SelectOpts {
  if (parseKeywords(pattern).length === 0 && opts.matchMode !== 'random') {
    return { ...opts, matchMode: 'random' };
  }
  return opts;
}

async function typeaheadSelectOption(
  page: Page,
  chosen: string,
  totalOptions: number,
  signal?: AbortSignal,
): Promise<void> {
  if (totalOptions <= TYPEAHEAD_OPTION_THRESHOLD) return;
  const firstChar = chosen.trim().charAt(0);
  if (!/^[\p{L}\p{N}]$/u.test(firstChar)) return;
  const inputFocused = await page
    .evaluate(() => {
      const active = document.activeElement;
      return active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
    })
    .catch(() => false);
  if (inputFocused) return;
  await raceAbort(page.keyboard.press(firstChar.toLowerCase()), signal).catch(() => undefined);
  await raceAbort(page.waitForTimeout(80), signal);
}

async function scrollOptionIntoPanelView(option: Locator, signal?: AbortSignal): Promise<void> {
  await raceAbort(
    option.evaluate((el) => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    }),
    signal,
  );
}

async function clickOption(
  page: Page,
  trigger: Locator,
  index: number,
  chosen: string,
  label: string,
  signal?: AbortSignal,
  totalOptions = 0,
  allowTypeahead = true,
): Promise<void> {
  if (allowTypeahead) {
    await typeaheadSelectOption(page, chosen, totalOptions, signal);
  }
  const option = page.locator(DEFAULT_OVERLAY_OPTIONS).nth(index);
  await scrollOptionIntoPanelView(option, signal);
  await ensureInteractiveAndClick(option, { signal });
  await page
    .locator(DEFAULT_OVERLAY_OPTIONS)
    .first()
    .waitFor({ state: 'hidden', timeout: 3_000 })
    .catch(() => closeOverlay(page));

  const raw =
    (await trigger.count().catch(() => 0)) > 0
      ? await trigger
          .evaluate(
            (el) => {
              if (el instanceof HTMLInputElement) return el.value;
              const v = el.querySelector('.mat-select-value-text, .mat-mdc-select-value-text, [data-select-value]');
              return (v ?? el).textContent ?? '';
            },
            undefined,
            { timeout: 1_000 },
          )
          .catch(() => '')
      : '';
  const shown = cleanText(raw).toLowerCase();
  if (shown !== '' && !shown.includes(chosen.toLowerCase())) {
    throw new DomToolkitError('APPLY_FAILED', `Selection for "${label}" was not applied`, {
      details: { field: label, chosen },
    });
  }
}

function failMatch(label: string, pattern: string, match: OptionMatch, available: OptionInfo[]): never {
  if (match.kind === 'ambiguous') {
    throw new DomToolkitError(
      'AMBIGUOUS',
      `Ambiguous option for "${label}" (strict mode): ${match.candidates.map((c) => `"${c}"`).join(', ')}`,
      { details: { field: label, reason: 'ambiguous', pattern, candidates: match.candidates } },
    );
  }
  throw new DomToolkitError('NO_MATCH', `No option matching "${pattern}" for "${label}"`, {
    details: { field: label, reason: 'no_match', pattern, available: available.map((o) => o.text) },
  });
}

async function selectOptionIndex(
  options: OptionInfo[],
  pattern: string,
  opts: SelectOpts,
  label: string,
  onBeforeFail?: () => Promise<void>,
): Promise<{ index: number; chosen: string }> {
  const log = opts.log ?? NOOP_LOGGER;
  const allValid = filterValidOptions(options, '').map((o) => o.text);
  log.info?.('Available select options', { field: label, options: allValid });

  if (opts.matchMode === 'random') {
    const valid = filterValidOptions(options, pattern, opts.excludeTexts);
    log.debug?.('Filtered valid options (random)', { field: label, options: valid.map((o) => o.text) });
    if (valid.length === 0) {
      await onBeforeFail?.();
      throw new DomToolkitError('NO_OPTIONS', `No valid options for "${label}"`, {
        details: { field: label, reason: 'no_options', available: options.map((o) => o.text) },
      });
    }
    const picked = valid[Math.floor(Math.random() * valid.length)]!;
    log.info?.('Option selected (random)', { field: label, chosen: picked.text, totalAvailable: valid.length });
    return { index: picked.index, chosen: picked.text };
  }

  const match = matchOptions(options, pattern, opts.matchMode ?? 'strict');
  if (match.kind !== 'chosen') {
    await onBeforeFail?.();
    failMatch(label, pattern, match, options);
  }
  const chosen = options[match.index]?.text ?? '';
  if (match.candidates.length > 1) {
    log.info?.(`Multiple options matched for "${label}"; chose one`, { chosen, candidates: match.candidates });
  }
  log.info?.('Option selected', { field: label, chosen });
  return { index: match.index, chosen };
}

async function chooseFromOverlay(
  page: Page,
  trigger: Locator,
  pattern: string,
  opts: SelectOpts,
  label: string,
): Promise<string> {
  const options = await readOverlayOptions(page, opts.signal);
  const { index, chosen } = await selectOptionIndex(options, pattern, opts, label, () => closeOverlay(page));
  await clickOption(page, trigger, index, chosen, label, opts.signal, options.length);
  return chosen;
}

async function pickNativeSelect(
  trigger: Locator,
  pattern: string,
  opts: SelectOpts,
  label: string,
): Promise<string> {
  const options = await raceAbort(
    trigger.evaluate((el) =>
      Array.from((el as HTMLSelectElement).options).map((o) => ({
        text: (o.textContent ?? '').replace(/\s+/g, ' ').trim(),
        disabled: o.disabled || o.value === '',
      })),
    ),
    opts.signal,
  );
  const { index, chosen } = await selectOptionIndex(options, pattern, opts, label);
  await raceAbort(trigger.selectOption({ index }), opts.signal);
  return chosen;
}

async function waitSelectEnabled(
  page: Page,
  trigger: Locator,
  label: string,
  timeoutMs: number,
  loadingOverlaySelector: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const overlay = page.locator(loadingOverlaySelector).first();
  for (;;) {
    signal?.throwIfAborted();
    const overlayVisible = await overlay.isVisible().catch(() => false);
    const disabled = await trigger
      .evaluate((el) => {
        if (el.getAttribute('aria-disabled') === 'true') return true;
        if (el.hasAttribute('disabled')) return true;
        if (el.classList.contains('mat-select-disabled') || el.classList.contains('mat-mdc-select-disabled')) {
          return true;
        }
        return false;
      })
      .catch(() => true);
    if (!overlayVisible && !disabled) return;
    if (Date.now() >= deadline) {
      throw new DomToolkitError('NOT_READY', `Select "${label}" remained disabled or blocked`, {
        details: { field: label, reason: 'no_options' },
      });
    }
    await raceAbort(page.waitForTimeout(100), signal);
  }
}

async function openTrigger(
  page: Page,
  selector: string | readonly string[],
  opts: SelectOpts,
): Promise<Locator> {
  const label = opts.label ?? (typeof selector === 'string' ? selector : selector[0] ?? 'select');
  const timeoutMs = opts.timeoutMs ?? FORM_TIMEOUT_MS;
  let trigger: Locator;
  if (typeof selector === 'string') {
    trigger = page.locator(selector).first();
    try {
      await raceAbort(trigger.waitFor({ state: 'visible', timeout: timeoutMs }), opts.signal);
    } catch (err) {
      if (opts.signal?.aborted === true) throw err;
      throw new DomToolkitError('NOT_FOUND', `Select "${label}" not found`, {
        details: { field: label, reason: 'not_found' },
      });
    }
  } else {
    const resolved = await resolveVisible(page, selector, timeoutMs, opts.signal);
    if (resolved === null) {
      throw new DomToolkitError('NOT_FOUND', `Select "${label}" not found`, {
        details: { field: label, reason: 'not_found' },
      });
    }
    trigger = resolved;
  }
  await raceAbort(trigger.scrollIntoViewIfNeeded({ timeout: timeoutMs }), opts.signal);
  return trigger;
}

async function readCurrentSelectText(trigger: Locator, isNative: boolean, signal?: AbortSignal): Promise<string> {
  const raw = await raceAbort(
    trigger.evaluate((el, native) => {
      if (native) {
        const sel = el as HTMLSelectElement;
        if (sel.value === '') return '';
        return sel.selectedOptions[0]?.textContent ?? '';
      }
      if (el instanceof HTMLInputElement) return el.value;
      const v = el.querySelector('.mat-select-value-text, .mat-mdc-select-value-text, [data-select-value]');
      return (v ?? el).textContent ?? '';
    }, isNative),
    signal,
  ).catch(() => '');
  return cleanText(raw);
}

function isAlreadySelectedMatch(current: string, pattern: string, opts: SelectOpts): boolean {
  if (current === '' || isPlaceholderOption(current) || opts.excludeTexts?.has(current)) return false;
  if (opts.matchMode === 'random') {
    return (
      parseKeywords(pattern).length === 0 ||
      matchOptions([{ text: current, disabled: false }], pattern, 'first').kind === 'chosen'
    );
  }
  return matchOptions([{ text: current, disabled: false }], pattern, opts.matchMode ?? 'strict').kind === 'chosen';
}

/**
 * Selects an option of an Angular Material `mat-select` (or native `<select>`) via
 * `.cdk-overlay-container` / `.cdk-overlay-pane`. `pattern` is CSV with OR semantics.
 * In `random` mode, `pattern` may be empty and a random valid option is chosen.
 */
export async function pickMatSelect(
  page: Page,
  selector: string | readonly string[],
  pattern: string,
  opts: SelectOpts = {},
): Promise<string> {
  const log = opts.log ?? NOOP_LOGGER;
  const label = opts.label ?? (typeof selector === 'string' ? selector : selector[0] ?? 'select');
  const effectiveOpts = normalizeSelectOpts(pattern, opts);
  const trigger = await openTrigger(page, selector, effectiveOpts);
  await waitSelectEnabled(
    page,
    trigger,
    label,
    effectiveOpts.timeoutMs ?? FORM_TIMEOUT_MS,
    effectiveOpts.loadingOverlaySelector ?? DEFAULT_LOADING_OVERLAY,
    effectiveOpts.signal,
  );
  const isNative =
    (await raceAbort(trigger.evaluate((el) => el.tagName.toLowerCase()), effectiveOpts.signal)) === 'select';

  if (effectiveOpts.skipIfAlreadySelected) {
    const current = await readCurrentSelectText(trigger, isNative, effectiveOpts.signal);
    if (isAlreadySelectedMatch(current, pattern, effectiveOpts)) {
      log.info?.('Option already auto-selected', { field: label, chosen: current });
      return current;
    }
  }
  if (isNative) {
    return pickNativeSelect(trigger, pattern, effectiveOpts, label);
  }

  await ensureInteractiveAndClick(trigger, { signal: effectiveOpts.signal, timeoutMs: effectiveOpts.timeoutMs });
  if (!(await waitOptions(page, effectiveOpts.timeoutMs ?? FORM_TIMEOUT_MS, effectiveOpts.signal))) {
    await closeOverlay(page);
    throw new DomToolkitError('NO_OPTIONS', `Option list for "${label}" is empty`, {
      details: { field: label, reason: 'no_options' },
    });
  }
  return chooseFromOverlay(page, trigger, pattern, effectiveOpts, label);
}

export interface ReadSelectOptionsResult {
  found: boolean;
  disabled: boolean;
  allOptions: OptionInfo[];
  validOptions: string[];
}

/**
 * Opens a `mat-select` (or reads a native `<select>`), lists its options without selecting one,
 * and closes the overlay. Never throws on missing, disabled, or empty selects.
 */
export async function readMatSelectOptions(
  page: Page,
  selector: string | readonly string[],
  opts: Pick<SelectOpts, 'label' | 'timeoutMs' | 'signal' | 'log' | 'loadingOverlaySelector'> = {},
): Promise<ReadSelectOptionsResult> {
  const label = opts.label ?? (typeof selector === 'string' ? selector : selector[0] ?? 'select');
  let trigger: Locator;
  try {
    trigger = await openTrigger(page, selector, opts);
  } catch (err) {
    if (opts.signal?.aborted === true) throw err;
    return { found: false, disabled: true, allOptions: [], validOptions: [] };
  }

  try {
    await waitSelectEnabled(
      page,
      trigger,
      label,
      Math.min(opts.timeoutMs ?? FORM_TIMEOUT_MS, 5_000),
      opts.loadingOverlaySelector ?? DEFAULT_LOADING_OVERLAY,
      opts.signal,
    );
  } catch (err) {
    if (opts.signal?.aborted === true) throw err;
    return { found: true, disabled: true, allOptions: [], validOptions: [] };
  }

  if ((await raceAbort(trigger.evaluate((el) => el.tagName.toLowerCase()), opts.signal)) === 'select') {
    const allOptions = await raceAbort(
      trigger.evaluate((el) =>
        Array.from((el as HTMLSelectElement).options).map((o) => ({
          text: (o.textContent ?? '').replace(/\s+/g, ' ').trim(),
          disabled: o.disabled || o.value === '',
        })),
      ),
      opts.signal,
    );
    return {
      found: true,
      disabled: false,
      allOptions,
      validOptions: filterValidOptions(allOptions, '').map((o) => o.text),
    };
  }

  await ensureInteractiveAndClick(trigger, { signal: opts.signal, timeoutMs: opts.timeoutMs });
  const hasOptions = await waitOptions(page, Math.min(opts.timeoutMs ?? FORM_TIMEOUT_MS, 3_000), opts.signal);
  const allOptions = hasOptions ? await readOverlayOptions(page, opts.signal) : [];
  await closeOverlay(page);
  return {
    found: true,
    disabled: false,
    allOptions,
    validOptions: filterValidOptions(allOptions, '').map((o) => o.text),
  };
}

/**
 * Autocomplete selection supporting both `<input matAutocomplete>` triggers and searchable
 * `mat-select` overlays. Each CSV keyword is typed in turn until options yield a match.
 */
export async function pickAutocomplete(
  page: Page,
  selector: string | readonly string[],
  pattern: string,
  opts: SelectOpts = {},
): Promise<string> {
  const log = opts.log ?? NOOP_LOGGER;
  const label = opts.label ?? (typeof selector === 'string' ? selector : selector[0] ?? 'autocomplete');
  const effectiveOpts = normalizeSelectOpts(pattern, opts);
  const keywords = parseKeywords(pattern);
  const trigger = await openTrigger(page, selector, effectiveOpts);
  const tag = await raceAbort(trigger.evaluate((el) => el.tagName.toLowerCase()), effectiveOpts.signal);
  if (tag === 'select') return pickNativeSelect(trigger, pattern, effectiveOpts, label);

  let searchBox: Locator | null = null;
  if (tag === 'input' || tag === 'textarea') {
    if (keywords.length === 0) {
      await ensureInteractiveAndClick(trigger, { signal: effectiveOpts.signal, timeoutMs: effectiveOpts.timeoutMs });
      if (!(await waitOptions(page, effectiveOpts.timeoutMs ?? FORM_TIMEOUT_MS, effectiveOpts.signal))) {
        await closeOverlay(page);
        throw new DomToolkitError('NO_OPTIONS', `Option list for "${label}" is empty`, {
          details: { field: label, reason: 'no_options' },
        });
      }
      return chooseFromOverlay(page, trigger, '', effectiveOpts, label);
    }
    searchBox = trigger;
  } else {
    await ensureInteractiveAndClick(trigger, { signal: effectiveOpts.signal, timeoutMs: effectiveOpts.timeoutMs });
    const box = page.locator(DEFAULT_AUTOCOMPLETE_BOX).first();
    const visible = await box
      .waitFor({ state: 'visible', timeout: 1_500 })
      .then(() => true)
      .catch(() => false);
    if (visible && keywords.length > 0) searchBox = box;
    else if (!(await waitOptions(page, effectiveOpts.timeoutMs ?? FORM_TIMEOUT_MS, effectiveOpts.signal))) {
      await closeOverlay(page);
      throw new DomToolkitError('NO_OPTIONS', `Option list for "${label}" is empty`, {
        details: { field: label, reason: 'no_options' },
      });
    }
  }
  if (searchBox === null) return chooseFromOverlay(page, trigger, pattern, effectiveOpts, label);

  let lastOptions: OptionInfo[] = [];
  let lastMatch: OptionMatch = { kind: 'none', candidates: [] };
  for (const kw of keywords) {
    await typeIntoLocator(page, searchBox, kw, { signal: effectiveOpts.signal, timeoutMs: effectiveOpts.timeoutMs });
    if (!(await waitOptions(page, 3_000, effectiveOpts.signal))) continue;
    await raceAbort(page.waitForTimeout(120), effectiveOpts.signal);
    lastOptions = await readOverlayOptions(page, effectiveOpts.signal);
    if (effectiveOpts.matchMode === 'random') {
      const { index, chosen } = await selectOptionIndex(lastOptions, pattern, effectiveOpts, label, () =>
        closeOverlay(page),
      );
      await clickOption(page, trigger, index, chosen, label, effectiveOpts.signal, lastOptions.length, false);
      log.info?.('Autocomplete option selected (random)', { field: label, chosen });
      return chosen;
    }
    lastMatch = matchOptions(lastOptions, pattern, effectiveOpts.matchMode ?? 'strict');
    if (lastMatch.kind === 'chosen') {
      const chosen = lastOptions[lastMatch.index]?.text ?? '';
      if (lastMatch.candidates.length > 1) {
        log.info?.(`Multiple options matched for "${label}"; chose one`, {
          chosen,
          candidates: lastMatch.candidates,
        });
      }
      await clickOption(page, trigger, lastMatch.index, chosen, label, effectiveOpts.signal, lastOptions.length, false);
      log.info?.('Autocomplete option selected', { field: label, chosen });
      return chosen;
    }
    if (lastMatch.kind === 'ambiguous') break;
  }
  await closeOverlay(page);
  failMatch(label, pattern, lastMatch, lastOptions);
}

/**
 * Selects a phone dial code (`+974`, `974`, or `Qatar (+974)`). Supports searchable `mat-select`,
 * native `<select>`, and plain `<input>` fields.
 */
export async function matchDialCode(
  page: Page,
  selector: string | readonly string[],
  raw: string,
  opts: SelectOpts = {},
): Promise<string> {
  const log = opts.log ?? NOOP_LOGGER;
  const label = opts.label ?? 'dialCode';
  const digits = raw.replace(/\D/g, '');
  const trigger = await openTrigger(page, selector, opts);
  const tag = await raceAbort(trigger.evaluate((el) => el.tagName.toLowerCase()), opts.signal);

  if (tag === 'input') {
    if (digits === '') {
      throw new DomToolkitError('INVALID_INPUT', `Dial code "${raw}" contains no digits`, {
        details: { field: label, reason: 'empty_pattern' },
      });
    }
    await fillVerified(page, trigger, digits, { ...opts, normalize: 'digits', label });
    return digits;
  }

  if (tag === 'select') {
    const options = await raceAbort(
      trigger.evaluate((el) =>
        Array.from((el as HTMLSelectElement).options).map((o) => ({
          text: (o.textContent ?? '').trim(),
          disabled: o.disabled,
        })),
      ),
      opts.signal,
    );
    if (digits === '') {
      const { index, chosen } = await selectOptionIndex(options, '', { ...opts, matchMode: 'random' }, label);
      await raceAbort(trigger.selectOption({ index }), opts.signal);
      return chosen;
    }
    const idx = findDialOptions(options, digits)[0];
    if (idx === undefined) {
      throw new DomToolkitError('NO_MATCH', `Dial code +${digits} not found`, {
        details: { field: label, reason: 'no_match' },
      });
    }
    await raceAbort(trigger.selectOption({ index: idx }), opts.signal);
    return options[idx]?.text ?? '';
  }

  await ensureInteractiveAndClick(trigger, { signal: opts.signal, timeoutMs: opts.timeoutMs });
  const box = page.locator(DEFAULT_AUTOCOMPLETE_BOX).first();
  const boxVisible = await box.isVisible().catch(() => false);
  if (digits === '') {
    if (!(await waitOptions(page, opts.timeoutMs ?? FORM_TIMEOUT_MS, opts.signal))) {
      await closeOverlay(page);
      throw new DomToolkitError('NO_OPTIONS', `Dial code list for "${label}" is empty`, {
        details: { field: label, reason: 'no_options' },
      });
    }
    return chooseFromOverlay(page, trigger, '', { ...opts, matchMode: 'random' }, label);
  }
  if (boxVisible) {
    await typeIntoLocator(page, box, digits, { signal: opts.signal, timeoutMs: opts.timeoutMs });
  }
  if (!(await waitOptions(page, opts.timeoutMs ?? FORM_TIMEOUT_MS, opts.signal))) {
    await closeOverlay(page);
    throw new DomToolkitError('NO_OPTIONS', `Dial code list for "${label}" is empty`, {
      details: { field: label, reason: 'no_options' },
    });
  }
  await raceAbort(page.waitForTimeout(100), opts.signal);
  const options = await readOverlayOptions(page, opts.signal);
  const found = findDialOptions(options, digits);
  const idx = found[0];
  if (idx === undefined) {
    await closeOverlay(page);
    throw new DomToolkitError('NO_MATCH', `Dial code +${digits} not found`, {
      details: { field: label, reason: 'no_match', available: options.map((o) => o.text) },
    });
  }
  const chosen = options[idx]?.text ?? '';
  if (found.length > 1) {
    log.info?.('Several options share the dial code; chose the first', {
      chosen,
      candidates: found.map((i) => options[i]?.text ?? ''),
    });
  }
  await clickOption(page, trigger, idx, chosen, label, opts.signal, options.length, !boxVisible);
  log.info?.('Dial code selected', { field: label, chosen });
  return chosen;
}
