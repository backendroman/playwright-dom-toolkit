import type { Locator, Page } from 'playwright';
import { DomToolkitError } from './errors.js';
import { NOOP_LOGGER, type ActionOpts, type Normalizer } from './types.js';
import { raceAbort, typeIntoLocator } from './utils.js';
import { assessElementVisibility, isControlVisuallyReady } from './visibility.js';

/** Default wait for a field or overlay to become visible. */
export const FORM_TIMEOUT_MS = 10_000;

export interface FillVerifiedOpts extends ActionOpts {
  normalize?: Normalizer;
  /** Human-readable field name for logs/errors (values themselves are never logged). */
  label?: string;
}

const MAT_ERROR_SELECTOR = 'mat-error, .mat-error, .mat-mdc-form-field-error';

function toNormalizeFn(normalize?: Normalizer): (value: string) => string {
  if (normalize === undefined) return (v) => v;
  if (typeof normalize === 'function') return normalize;
  switch (normalize) {
    case 'trim':
      return (v) => v.replace(/\s+/g, ' ');
    case 'upper':
      return (v) => v.replace(/\s+/g, '').toUpperCase();
    case 'lower':
      return (v) => v.toLowerCase();
    case 'digits':
      return (v) => v.replace(/\D/g, '');
  }
}

export function valuesMatch(actual: string, expected: string, normalize?: Normalizer): boolean {
  const norm = toNormalizeFn(normalize);
  return norm(actual.trim()) === norm(expected.trim());
}

/**
 * Returns the highest-scoring *human-visible* element among `selectors` (tried in order),
 * waiting up to `timeoutMs` for any of them to appear. Filters out Stage A honeypot/hidden
 * elements and scores all matches so DOM-order decoys do not shadow real controls.
 */
export async function resolveVisible(
  page: Page,
  selectors: readonly string[],
  timeoutMs = FORM_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    for (const selector of selectors) {
      const all = page.locator(selector);
      const count = await all.count().catch(() => 0);
      let best: { locator: Locator; score: number } | null = null;
      for (let i = 0; i < count; i += 1) {
        const candidate = all.nth(i);
        const res = await assessElementVisibility(candidate);
        if (!res.visible) continue;
        if (best === null || res.score > best.score) {
          best = { locator: candidate, score: res.score };
        }
      }
      if (best !== null) return best.locator;
    }
    if (Date.now() >= deadline) return null;
    await raceAbort(page.waitForTimeout(150), signal);
  }
}

/**
 * Fills a text input character-by-character and verifies the value present in the DOM:
 * 1. Type -> blur -> compare (with optional normalizer).
 * 2. On mismatch: retry once -> blur -> compare.
 * 3. Still mismatched -> throws `DomToolkitError('VALIDATION')`.
 */
export async function fillVerified(
  page: Page,
  locator: Locator,
  value: string,
  opts: FillVerifiedOpts = {},
): Promise<void> {
  const log = opts.log ?? NOOP_LOGGER;
  const { signal, normalize, timeoutMs = FORM_TIMEOUT_MS } = opts;
  const label = opts.label ?? 'field';
  signal?.throwIfAborted();

  if (!(await isControlVisuallyReady(locator, { requireText: false }))) {
    throw new DomToolkitError('NOT_READY', `Field "${label}" is not visually ready (collapsed)`, {
      details: { field: label },
    });
  }

  await typeIntoLocator(page, locator, value, { signal, timeoutMs });
  await raceAbort(locator.blur({ timeout: timeoutMs }), signal);

  let actual = await raceAbort(locator.inputValue({ timeout: timeoutMs }), signal);
  if (valuesMatch(actual, value, normalize)) {
    log.debug?.('Field filled', { field: label });
    return;
  }

  log.warn?.('Field value mismatch after typing; retrying', {
    field: label,
    expectedLength: value.length,
    actualLength: actual.length,
  });
  await typeIntoLocator(page, locator, value, { signal, timeoutMs });
  await raceAbort(locator.blur({ timeout: timeoutMs }), signal);

  actual = await raceAbort(locator.inputValue({ timeout: timeoutMs }), signal);
  if (valuesMatch(actual, value, normalize)) {
    log.info?.('Field filled via retry', { field: label });
    return;
  }

  throw new DomToolkitError(
    'VALIDATION',
    `Field "${label}" did not accept the value (DOM value differs after retry)`,
    { details: { field: label, expectedLength: value.length, actualLength: actual.length } },
  );
}

/** Texts of all visible `mat-error` elements (deduplicated, whitespace-collapsed). */
export async function readMatErrors(page: Page, signal?: AbortSignal): Promise<string[]> {
  const texts = await raceAbort(
    page.locator(MAT_ERROR_SELECTOR).evaluateAll((nodes) =>
      nodes
        .filter((n) => {
          const el = n as HTMLElement;
          const style = window.getComputedStyle(el);
          return el.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        })
        .map((n) => (n.textContent ?? '').replace(/\s+/g, ' ').trim())
        .filter((t) => t.length > 0),
    ),
    signal,
  );
  return [...new Set(texts)];
}

/**
 * Checks visible `[required]` / `[aria-required="true"]` controls before form submission.
 * Hidden conditional or honeypot fields are ignored; any unfilled visible field throws
 * `DomToolkitError('VALIDATION')` alongside active `mat-error` messages.
 */
export async function assertNoUnfilledRequiredFields(
  page: Page,
  opts: ActionOpts & { scope?: string } = {},
): Promise<void> {
  const log = opts.log ?? NOOP_LOGGER;
  const { signal } = opts;
  const root = page.locator(opts.scope ?? 'body').first();

  const empty = await raceAbort(
    // Browser-side code: avoid named inner functions (esbuild keepNames wraps them in __name).
    root.evaluate((rootEl) => {
      const out: string[] = [];
      for (const el of Array.from(rootEl.querySelectorAll('[required], [aria-required="true"]'))) {
        if ((el as HTMLInputElement).disabled === true || el.getAttribute('aria-disabled') === 'true') continue;
        const h = el as HTMLElement;
        if (h.getClientRects().length === 0) continue;
        const rect = h.getBoundingClientRect();
        if (rect.width < 5 || rect.height < 5) continue;
        if (rect.right + window.scrollX <= 0 || rect.bottom + window.scrollY <= 0) continue;

        let hiddenByAncestor = false;
        let cur: Element | null = h;
        while (cur && cur.nodeType === 1) {
          if (cur.hasAttribute('inert') || cur.getAttribute('aria-hidden') === 'true') {
            hiddenByAncestor = true;
            break;
          }
          const st = window.getComputedStyle(cur);
          if (
            st.visibility === 'hidden' ||
            st.visibility === 'collapse' ||
            st.display === 'none' ||
            parseFloat(st.opacity) < 0.05
          ) {
            hiddenByAncestor = true;
            break;
          }
          cur = cur.parentElement;
        }
        if (hiddenByAncestor) continue;

        let isEmpty = false;
        if (el instanceof HTMLInputElement) {
          if (el.type === 'checkbox') {
            isEmpty = !el.checked;
          } else if (el.type === 'radio') {
            isEmpty =
              el.name === ''
                ? !el.checked
                : !Array.from(
                    document.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(el.name)}"]`),
                  ).some((r) => r.checked);
          } else if (el.type === 'file') {
            isEmpty = (el.files?.length ?? 0) === 0;
          } else {
            isEmpty = el.value.trim() === '';
          }
        } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
          isEmpty = el.value.trim() === '';
        } else {
          const ariaChecked = el.getAttribute('aria-checked');
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute('role');
          if (ariaChecked !== null) {
            isEmpty = ariaChecked !== 'true';
          } else if (tag === 'mat-select' || role === 'combobox' || role === 'listbox') {
            const valueText = el.querySelector('.mat-select-value-text, .mat-mdc-select-value-text, [data-select-value]');
            isEmpty = (valueText?.textContent ?? '').trim() === '';
          } else {
            const nested = el.querySelector('input, textarea, select');
            if (nested instanceof HTMLInputElement || nested instanceof HTMLTextAreaElement) {
              isEmpty = nested.value.trim() === '';
            }
          }
        }
        if (!isEmpty) continue;

        out.push(
          el.getAttribute('formcontrolname') ??
            el.getAttribute('name') ??
            (el.id !== '' ? el.id : null) ??
            el.getAttribute('aria-label') ??
            el.getAttribute('placeholder') ??
            el.tagName.toLowerCase(),
        );
      }
      return [...new Set(out)];
    }),
    signal,
  );

  if (empty.length === 0) {
    log.debug?.('All visible required fields are filled');
    return;
  }

  const matErrors = await readMatErrors(page, signal).catch(() => [] as string[]);
  log.error?.('Unfilled required fields before submit', { fields: empty, matErrors });
  throw new DomToolkitError(
    'VALIDATION',
    `Unfilled required fields: ${empty.join(', ')}${matErrors.length > 0 ? `; errors: ${matErrors.join(' | ')}` : ''}`,
    { details: { fields: empty, matErrors } },
  );
}
