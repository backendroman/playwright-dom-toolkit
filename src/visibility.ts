import type { Locator, Page } from 'playwright';

export interface CandidateAssessment {
  visible: boolean;
  score: number;
  reasons: string[];
}

/**
 * Stage A (pre-scroll) visibility and honeypot scoring for a single element.
 *
 * Rejects elements hidden via `display: none`, `visibility: hidden`, cascading `opacity < 0.05`,
 * `scale(0)` transforms, `clip`/`clip-path`, `overflow: hidden` ancestor clipping, `inert`,
 * `pointer-events: none`, off-screen/out-of-bounds coordinates, or sub-minimum dimensions.
 * Passing candidates are scored using accessibility, label, framework, and bait-name signals.
 */
export async function assessElementVisibility(locator: Locator): Promise<CandidateAssessment> {
  if (typeof locator.evaluate !== 'function') {
    const ok = await locator.isVisible().catch(() => false);
    return { visible: ok, score: 0, reasons: ok ? [] : ['not_visible'] };
  }

  try {
    return await locator.evaluate((el) => {
      // Browser-side code: avoid named inner functions (esbuild keepNames wraps them in __name).
      const reasons: string[] = [];

      if (el instanceof HTMLInputElement && (el.type || 'text').toLowerCase() === 'hidden') {
        return { visible: false, score: -Infinity, reasons: ['type_hidden'] };
      }

      let kind: 'text' | 'box' | 'other' = 'other';
      if (el instanceof HTMLTextAreaElement) {
        kind = 'text';
      } else if (el instanceof HTMLInputElement) {
        const t = (el.type || 'text').toLowerCase();
        kind = t === 'checkbox' || t === 'radio' || t === 'file' ? 'box' : 'text';
      }

      // For checkbox/radio/file, custom UI libraries often hide the native <input> inside a visible <label> or wrapper.
      let target: Element = el;
      if (kind === 'box') {
        const rawRect = el.getBoundingClientRect();
        const rawStyle = window.getComputedStyle(el);
        const inputHidden =
          rawRect.width < 5 ||
          rawRect.height < 5 ||
          parseFloat(rawStyle.opacity) < 0.05 ||
          rawStyle.pointerEvents === 'none';
        if (inputHidden) {
          const id = el.getAttribute('id');
          const forLabel = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
          const wrapper = el.closest(
            'label, mat-checkbox, mat-radio-button, .mat-checkbox, .mat-radio-button, .mat-mdc-checkbox, .mat-mdc-radio-button',
          );
          if (forLabel) {
            target = forLabel;
          } else if (wrapper) {
            target = wrapper;
          }
        }
      }

      if (target.getClientRects().length === 0) {
        return { visible: false, score: -Infinity, reasons: ['no_client_rects'] };
      }

      const rect = target.getBoundingClientRect();
      const minSize = kind === 'text' ? 15 : 5;
      if (rect.width < minSize || rect.height < minSize) {
        return { visible: false, score: -Infinity, reasons: ['too_small'] };
      }

      let clipLeft = rect.left;
      let clipTop = rect.top;
      let clipRight = rect.right;
      let clipBottom = rect.bottom;

      const insetRe = new RegExp('inset\\(\\s*(?:[5-9]\\d|100)%');
      let targetStyle: CSSStyleDeclaration | null = null;
      let ariaHiddenAncestor = false;
      let cur: Element | null = target;
      while (cur && cur.nodeType === 1) {
        if (cur.hasAttribute('inert')) {
          return { visible: false, score: -Infinity, reasons: ['inert'] };
        }
        if (target === el && !ariaHiddenAncestor && cur.getAttribute('aria-hidden') === 'true') {
          ariaHiddenAncestor = true;
        }
        const st = window.getComputedStyle(cur);
        if (!targetStyle) targetStyle = st;
        if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') {
          return { visible: false, score: -Infinity, reasons: ['css_hidden'] };
        }
        if (parseFloat(st.opacity) < 0.05) {
          return { visible: false, score: -Infinity, reasons: ['opacity_zero'] };
        }
        if (st.transform && st.transform !== 'none') {
          try {
            const m = new DOMMatrix(st.transform);
            if (Math.abs(m.a) < 0.05 || Math.abs(m.d) < 0.05) {
              return { visible: false, score: -Infinity, reasons: ['transform_scale_zero'] };
            }
          } catch {
            // Ignore unparseable transform strings.
          }
        }
        if (
          st.clip === 'rect(0px, 0px, 0px, 0px)' ||
          insetRe.test(st.clipPath || '')
        ) {
          return { visible: false, score: -Infinity, reasons: ['clipped'] };
        }
        if (
          cur !== target &&
          (st.overflowX === 'hidden' ||
            st.overflowX === 'clip' ||
            st.overflowY === 'hidden' ||
            st.overflowY === 'clip')
        ) {
          const pRect = cur.getBoundingClientRect();
          clipLeft = Math.max(clipLeft, pRect.left);
          clipTop = Math.max(clipTop, pRect.top);
          clipRight = Math.min(clipRight, pRect.right);
          clipBottom = Math.min(clipBottom, pRect.bottom);
        }
        cur = cur.parentElement;
      }

      if (clipRight - clipLeft < minSize || clipBottom - clipTop < minSize) {
        return { visible: false, score: -Infinity, reasons: ['overflow_clipped'] };
      }

      const resolvedTargetStyle = targetStyle ?? window.getComputedStyle(target);
      if (resolvedTargetStyle.pointerEvents === 'none') {
        return { visible: false, score: -Infinity, reasons: ['pointer_events_none'] };
      }
      if (kind === 'text') {
        if (parseFloat(resolvedTargetStyle.fontSize) === 0) {
          return { visible: false, score: -Infinity, reasons: ['font_size_zero'] };
        }
        if (parseFloat(resolvedTargetStyle.textIndent) <= -500) {
          return { visible: false, score: -Infinity, reasons: ['negative_text_indent'] };
        }
      }

      const docLeft = rect.left + window.scrollX;
      const docTop = rect.top + window.scrollY;
      const docRight = rect.right + window.scrollX;
      const docBottom = rect.bottom + window.scrollY;
      if (docRight <= 0 || docBottom <= 0) {
        return { visible: false, score: -Infinity, reasons: ['offscreen_negative'] };
      }
      const docW = document.documentElement.scrollWidth;
      const docH = document.documentElement.scrollHeight;
      if ((docW > 0 && docLeft >= docW) || (docH > 0 && docTop >= docH)) {
        return { visible: false, score: -Infinity, reasons: ['offscreen_overflow'] };
      }

      // Scoring phase for candidates that passed Stage A.
      let score = 0;

      if (target !== el) {
        let aCur: Element | null = el;
        while (aCur && aCur.nodeType === 1) {
          if (aCur.getAttribute('aria-hidden') === 'true') {
            ariaHiddenAncestor = true;
            break;
          }
          aCur = aCur.parentElement;
        }
      }
      if (ariaHiddenAncestor) {
        score -= 50;
        reasons.push('aria_hidden');
      }

      const rawTabIndex = el.getAttribute('tabindex');
      if (
        rawTabIndex === '-1' &&
        (kind === 'text' || el instanceof HTMLButtonElement || el instanceof HTMLSelectElement)
      ) {
        score -= 40;
        reasons.push('tabindex_-1');
      }

      if (kind === 'text') {
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        if (ac === 'off' || ac === 'new-password') {
          const otpIdent = [
            el.getAttribute('formcontrolname') || '',
            el.getAttribute('name') || '',
            el.getAttribute('id') || '',
            el.getAttribute('placeholder') || '',
            el.getAttribute('aria-label') || '',
          ].join(' ');
          const isPasswordOrOtp =
            (el instanceof HTMLInputElement && (el.type || '').toLowerCase() === 'password') ||
            /(?:^|[^a-z])otp|otp(?=[A-Z0-9_-]|$)|otpcode|one[-_]?time[-_]?code|\b(2fa|totp)\b/i.test(otpIdent);
          score -= isPasswordOrOtp ? 1 : 15;
          reasons.push(isPasswordOrOtp ? 'autocomplete_off_sensitive' : 'autocomplete_off');
        }
      }

      const elId = el.getAttribute('id') || '';
      const hasForLabel = elId !== '' && document.querySelector(`label[for="${CSS.escape(elId)}"]`) !== null;
      const hasWrappingLabel = el.closest('label') !== null;
      const matField = el.closest('mat-form-field, .mat-form-field, .mat-mdc-form-field');
      const hasMatLabel = matField !== null && matField.querySelector('mat-label, label') !== null;
      const hasVisibleLabel = hasForLabel || hasWrappingLabel || hasMatLabel;
      const hasAriaLabel = !!(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'));
      const hasPlaceholder = !!el.getAttribute('placeholder');

      if (hasVisibleLabel) {
        score += 25;
        reasons.push('has_label');
      } else if (kind === 'text' && !hasAriaLabel && !hasPlaceholder) {
        score -= 25;
        reasons.push('no_user_label');
      }

      const ident = [
        el.getAttribute('name') || '',
        elId,
        typeof el.className === 'string' ? el.className : '',
      ].join(' ');
      if (
        /\b(website|url|homepage|fax|company_name|middle_name|address2|confirm_email|phone_confirm|honeypot|decoy|trap)\b|hp_|_hp\b|\bbot_/i.test(
          ident,
        )
      ) {
        score -= 60;
        reasons.push('bait_name');
      }

      const hasFrameworkOrRequired =
        el.hasAttribute('required') ||
        el.getAttribute('aria-required') === 'true' ||
        el.hasAttribute('formcontrolname') ||
        el.classList.contains('ng-valid') ||
        el.classList.contains('ng-invalid') ||
        Array.from(el.attributes).some((a) => a.name.startsWith('ng-reflect-'));
      if (hasFrameworkOrRequired) {
        score += 20;
        reasons.push('framework_or_required');
      }

      const form = el.closest('form');
      if (form && form.querySelector('button[type="submit"], input[type="submit"], button:not([type])')) {
        score += 10;
        reasons.push('in_form_with_submit');
      }

      if (rect.width >= 50 && rect.height >= 20) {
        score += 1;
      }

      return { visible: true, score, reasons };
    }, undefined, { timeout: 500 });
  } catch {
    return { visible: false, score: -Infinity, reasons: ['eval_failed'] };
  }
}

export interface HitTestResult {
  ok: boolean;
  reason?: string;
  blocker?: string;
}

/**
 * Stage B (post-scroll) hit-test verification with blocker diagnostics.
 * Confirms `document.elementFromPoint(centerX, centerY)` hits `locator`, a descendant,
 * an ancestor, or an associated `<label>` rather than an opaque covering layer.
 */
export async function diagnoseHitTest(locator: Locator): Promise<HitTestResult> {
  if (typeof locator.evaluate !== 'function') return { ok: true };
  try {
    return await locator.evaluate((el) => {
      if (typeof document.elementFromPoint !== 'function') return { ok: true };
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'empty_rect' };
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) {
        return {
          ok: false,
          reason: 'outside_viewport',
          blocker: `outside viewport (${Math.round(cx)}, ${Math.round(cy)} vs ${window.innerWidth}x${window.innerHeight})`,
        };
      }
      const hit = document.elementFromPoint(cx, cy);
      if (!hit) return { ok: false, reason: 'no_hit', blocker: 'no element at point' };
      if (hit === el || el.contains(hit) || hit.contains(el)) return { ok: true };

      const elId = el.getAttribute('id');
      if (elId && hit.closest(`label[for="${CSS.escape(elId)}"]`) !== null) return { ok: true };
      const elLabel = el.closest('label');
      if (elLabel !== null && elLabel === hit.closest('label')) return { ok: true };

      const overlay = hit.closest(
        'ngb-datepicker, bs-datepicker-container, .bs-datepicker, .mat-datepicker-content, .cdk-overlay-pane, #onetrust-banner-sdk, .onetrust-pc-dark-filter, .ngx-overlay',
      );
      const target = overlay ?? hit;
      const tag = target.tagName.toLowerCase();
      const idPart = target.id ? `#${target.id}` : '';
      const clsPart =
        typeof target.className === 'string' && target.className.trim() !== ''
          ? `.${target.className.trim().split(/\s+/).slice(0, 3).join('.')}`
          : '';
      return {
        ok: false,
        reason: overlay ? 'overlay' : 'obscured',
        blocker: `${tag}${idPart}${clsPart}`,
      };
    }, undefined, { timeout: 1_000 });
  } catch {
    return { ok: true };
  }
}

export async function verifyHitTest(locator: Locator): Promise<boolean> {
  return (await diagnoseHitTest(locator)).ok;
}

/**
 * Evaluates all elements matching `selector`, filters out Stage A hidden/honeypot
 * candidates, and returns the highest-scoring locator (or `null` if none pass).
 */
export async function findBestVisibleLocator(page: Page, selector: string): Promise<Locator | null> {
  const all = page.locator(selector);
  if (typeof all.count !== 'function' || typeof all.nth !== 'function') {
    const first = all.first();
    const res = await assessElementVisibility(first);
    return res.visible ? first : null;
  }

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
  return best?.locator ?? null;
}

/**
 * Returns the highest-scoring visible element matching `selector`, falling back to
 * `.first()` when no candidate is visible yet.
 */
export async function pickBestVisibleLocator(page: Page, selector: string): Promise<Locator> {
  return (await findBestVisibleLocator(page, selector)) ?? page.locator(selector).first();
}

export async function isHumanVisible(page: Page, selector: string): Promise<boolean> {
  return (await findBestVisibleLocator(page, selector)) !== null;
}

export interface VisualReadinessOptions {
  /** Require non-empty `innerText` or `aria-label` (for action buttons whose label comes from i18n). */
  requireText?: boolean;
  /** Minimum rendered height in px (default: 20 for buttons, 16 for inputs). */
  minHeightPx?: number;
  /** Minimum rendered width in px (default: 20). */
  minWidthPx?: number;
}

/**
 * Checks that a button or form field is visually rendered (non-collapsed bounding box, and for
 * buttons, non-empty label text / `aria-label` so collapsed i18n-less controls are rejected).
 */
export async function isControlVisuallyReady(
  locator: Locator,
  opts: VisualReadinessOptions = {},
): Promise<boolean> {
  const requireText = opts.requireText === true;
  const minHeightPx = opts.minHeightPx ?? (requireText ? 20 : 16);
  const minWidthPx = opts.minWidthPx ?? 20;
  const loc = locator as unknown as {
    innerText?: (options?: { timeout?: number }) => Promise<string>;
    getAttribute?: (name: string, options?: { timeout?: number }) => Promise<string | null>;
    boundingBox?: (options?: { timeout?: number }) => Promise<{ width: number; height: number } | null>;
  };

  if (requireText && typeof loc.innerText === 'function') {
    const text = (await loc.innerText({ timeout: 1_000 }).catch(() => '')).trim();
    if (text.length === 0) {
      const ariaLabel =
        typeof loc.getAttribute === 'function'
          ? ((await loc.getAttribute('aria-label', { timeout: 1_000 }).catch(() => null)) ?? '').trim()
          : '';
      if (ariaLabel.length === 0) return false;
    }
  }

  if (typeof loc.boundingBox === 'function') {
    const box = await loc.boundingBox({ timeout: 1_000 }).catch(() => null);
    if (box !== null && (box.height < minHeightPx || box.width < minWidthPx)) {
      return false;
    }
  }

  return true;
}
