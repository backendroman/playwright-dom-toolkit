import type { Locator, Page } from 'playwright';
import { DomToolkitError } from './errors.js';
import { diagnoseHitTest, isControlVisuallyReady } from './visibility.js';

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
  }
}

export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** Collapses internal whitespace and trims outer spaces. */
export function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export interface InteractOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Scrolls `locator` into view, verifies Stage B hit-test (`diagnoseHitTest`) with brief retry
 * for transient fading overlays, and throws `DomToolkitError('NOT_READY')` if persistently obscured.
 */
export async function ensureInteractiveAndClick(
  locator: Locator,
  opts: InteractOpts = {},
): Promise<void> {
  const { signal, timeoutMs = 10_000 } = opts;
  throwIfAborted(signal);
  await raceAbort(locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }), signal);

  const hitDeadline = Date.now() + Math.min(timeoutMs, 1_500);
  let lastHit = await diagnoseHitTest(locator);
  while (!lastHit.ok && (lastHit.reason === 'overlay' || lastHit.reason === 'obscured')) {
    if (Date.now() >= hitDeadline) break;
    await abortableSleep(50, signal);
    lastHit = await diagnoseHitTest(locator);
  }
  if (!lastHit.ok) {
    throw new DomToolkitError(
      'NOT_READY',
      `Element failed hit-test (${lastHit.reason ?? 'obscured'}${lastHit.blocker ? `: ${lastHit.blocker}` : ''})`,
      { details: { reason: lastHit.reason, blocker: lastHit.blocker } },
    );
  }

  await raceAbort(locator.click({ timeout: timeoutMs }), signal);
}

/**
 * Focuses `locator`, clears existing text, and types `value` character-by-character so SPA
 * controls receive full keyboard/input event sequences (`focus`, `keydown`, `keypress`, `input`, `keyup`).
 */
export async function typeIntoLocator(
  _page: Page,
  locator: Locator,
  value: string,
  opts: InteractOpts = {},
): Promise<void> {
  const { signal, timeoutMs = 10_000 } = opts;
  throwIfAborted(signal);
  await ensureInteractiveAndClick(locator, { signal, timeoutMs });
  if (!(await isControlVisuallyReady(locator, { requireText: false }))) {
    throw new DomToolkitError('NOT_READY', 'Control is not visually ready for typing');
  }
  await raceAbort(locator.fill('', { timeout: timeoutMs }), signal);
  if (value.length > 0) {
    await raceAbort(locator.pressSequentially(value, { delay: 5, timeout: timeoutMs }), signal);
  }
}
