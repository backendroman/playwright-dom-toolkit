import fs from 'node:fs';
import { transformSync } from 'esbuild';
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertNoUnfilledRequiredFields,
  assessElementVisibility,
  diagnoseHitTest,
  ensureInteractiveAndClick,
  fillVerified,
  findBestVisibleLocator,
  isControlVisuallyReady,
  isHumanVisible,
  pickBestVisibleLocator,
  resolveVisible,
  verifyHitTest,
} from '../src/index.js';
import { launchTestBrowser } from './helpers/browser.js';

function assertNoEsbuildNameHelpers(filePath: string): void {
  const src = fs.readFileSync(filePath, 'utf8');
  const compiled = transformSync(src, { loader: 'ts', keepNames: true, format: 'esm' }).code;
  const browserCall = /\.(evaluate|evaluateAll|addInitScript)\(/g;
  for (const m of compiled.matchAll(browserCall)) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let i = start;
    let quote: string | null = null;
    while (i < compiled.length && depth > 0) {
      const ch = compiled[i];
      if (quote !== null) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      i += 1;
    }
    expect(compiled.slice(start, i - 1)).not.toContain('__name(');
  }
}

describe('esbuild keepNames browser compatibility', () => {
  it('emits no __name() inside browser evaluation callbacks', () => {
    for (const f of ['src/visibility.ts', 'src/fields.ts', 'src/selects.ts', 'src/dates.ts']) {
      assertNoEsbuildNameHelpers(f);
    }
  });
});

describe('DOM visibility, honeypot scoring, and Stage B hit-test', () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    browser = await launchTestBrowser();
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    page = await context.newPage();
  });

  afterEach(async () => {
    await page.setContent('');
  });

  afterAll(async () => {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  });

  it('rejects Stage A CSS and geometry honeypot tricks on text inputs', async () => {
    await page.setContent(`
      <form>
        <input id="hp-opacity" type="text" style="opacity: 0; width: 200px; height: 30px;" />
        <div style="opacity: 0.01;">
          <input id="hp-parent-opacity" type="text" style="width: 200px; height: 30px;" />
        </div>
        <input id="hp-scale" type="text" style="transform: scale(0.01); width: 200px; height: 30px;" />
        <input id="hp-clip" type="text" style="clip-path: inset(50%); width: 200px; height: 30px;" />
        <div style="width: 0; height: 0; overflow: hidden;">
          <input id="hp-overflow" type="text" style="width: 200px; height: 30px;" />
        </div>
        <input id="hp-offscreen" type="text" style="position: absolute; left: -9999px; width: 200px; height: 30px;" />
        <input id="hp-pointer" type="text" style="pointer-events: none; width: 200px; height: 30px;" />
        <input id="hp-tiny" type="text" style="width: 4px; height: 4px;" />
        <input id="hp-fontsize" type="text" style="font-size: 0; width: 200px; height: 30px;" />
        <input id="hp-indent" type="text" style="text-indent: -9999px; width: 200px; height: 30px;" />
        <input id="hp-inert" type="text" inert style="width: 200px; height: 30px;" />
        <input id="real" type="text" style="width: 200px; height: 30px;" />
      </form>
    `);

    const honeypots = [
      '#hp-opacity',
      '#hp-parent-opacity',
      '#hp-scale',
      '#hp-clip',
      '#hp-overflow',
      '#hp-offscreen',
      '#hp-pointer',
      '#hp-tiny',
      '#hp-fontsize',
      '#hp-indent',
      '#hp-inert',
    ];
    for (const sel of honeypots) {
      const res = await assessElementVisibility(page.locator(sel));
      expect(res.visible, `expected ${sel} to be rejected`).toBe(false);
    }

    const realRes = await assessElementVisibility(page.locator('#real'));
    expect(realRes.visible).toBe(true);
  });

  it('allows custom checkbox/radio/file inputs hidden inside a visible label', async () => {
    await page.setContent(`
      <form>
        <label for="cb" style="display: inline-block; width: 120px; height: 24px;">
          <input id="cb" type="checkbox" style="opacity: 0; width: 1px; height: 1px;" />
          Accept terms
        </label>
      </form>
    `);
    const res = await assessElementVisibility(page.locator('#cb'));
    expect(res.visible).toBe(true);
  });

  it('picks the real input over an earlier DOM-order decoy via scoring', async () => {
    await page.setContent(`
      <form>
        <input id="decoy-email" name="email" type="email" tabindex="-1" aria-hidden="true" autocomplete="off" class="hp_trap" style="width: 200px; height: 30px;" />
        <label for="real-email">Email</label>
        <input id="real-email" name="email" type="email" required style="width: 200px; height: 30px;" />
        <button type="submit">Sign In</button>
      </form>
    `);

    const best = await pickBestVisibleLocator(page, 'input[name="email"]');
    expect(await best.getAttribute('id')).toBe('real-email');

    const resolved = await resolveVisible(page, ['input[name="email"]'], 500);
    expect(resolved).not.toBeNull();
    expect(await resolved!.getAttribute('id')).toBe('real-email');
    expect(await isHumanVisible(page, 'input[name="email"]')).toBe(true);
  });

  it('returns null from findBestVisibleLocator when only honeypots exist', async () => {
    await page.setContent(`
      <input name="email" type="email" style="opacity: 0; width: 200px; height: 30px;" />
      <input name="email" type="email" style="position: absolute; left: -9999px; width: 200px; height: 30px;" />
    `);
    expect(await findBestVisibleLocator(page, 'input[name="email"]')).toBeNull();
    expect(await isHumanVisible(page, 'input[name="email"]')).toBe(false);
  });

  it('diagnoses obscured elements in Stage B hit-test and waits for transient overlays', async () => {
    await page.setContent(`
      <div style="position: relative; width: 240px; height: 40px;">
        <input id="covered" type="text" style="width: 220px; height: 34px;" />
        <div id="cover" style="position: absolute; inset: 0; background: white; z-index: 10;"></div>
      </div>
      <div style="position: relative; width: 240px; height: 48px; margin-top: 12px;">
        <button id="transient-btn" type="button" style="width: 220px; height: 40px;">Start</button>
        <div id="fading-cover" style="position: absolute; inset: 0; background: rgba(0,0,0,0.1); z-index: 10;"></div>
      </div>
    `);

    expect(await verifyHitTest(page.locator('#covered'))).toBe(false);
    const diag = await diagnoseHitTest(page.locator('#covered'));
    expect(diag.ok).toBe(false);
    expect(diag.blocker).toContain('div#cover');

    await expect(
      ensureInteractiveAndClick(page.locator('#covered'), { timeoutMs: 300 }),
    ).rejects.toThrow(/hit-test/i);

    await page.evaluate(() => {
      (window as unknown as { __clicked: boolean }).__clicked = false;
      document.getElementById('transient-btn')?.addEventListener('click', () => {
        (window as unknown as { __clicked: boolean }).__clicked = true;
      });
      setTimeout(() => {
        document.getElementById('fading-cover')?.remove();
      }, 200);
    });

    await ensureInteractiveAndClick(page.locator('#transient-btn'), { timeoutMs: 2_000 });
    expect(await page.evaluate(() => (window as unknown as { __clicked: boolean }).__clicked)).toBe(true);
  });

  it('checks visual readiness for buttons (requires text or aria-label) and inputs', async () => {
    await page.setContent(`
      <button id="empty-btn" style="width: 80px; height: 30px;"></button>
      <button id="labeled-btn" aria-label="Save" style="width: 80px; height: 30px;"></button>
      <input id="collapsed-input" style="width: 4px; height: 20px;" />
    `);
    expect(await isControlVisuallyReady(page.locator('#empty-btn'), { requireText: true })).toBe(false);
    expect(await isControlVisuallyReady(page.locator('#labeled-btn'), { requireText: true })).toBe(true);
    expect(await isControlVisuallyReady(page.locator('#collapsed-input'), { requireText: false })).toBe(false);
  });

  it('ignores hidden/honeypot [required] fields in assertNoUnfilledRequiredFields', async () => {
    await page.setContent(`
      <form>
        <input name="hp_req_opacity" required style="opacity: 0; width: 200px; height: 30px;" />
        <input name="hp_req_offscreen" required style="position: absolute; left: -9999px; width: 200px; height: 30px;" />
        <input name="hp_req_aria" required aria-hidden="true" style="width: 200px; height: 30px;" />
        <input name="real" required value="filled" style="width: 200px; height: 30px;" />
      </form>
    `);
    await expect(assertNoUnfilledRequiredFields(page)).resolves.toBeUndefined();
  });

  it('applies minimal (-1) penalty for autocomplete="off" on password and OTP fields', async () => {
    await page.setContent(`
      <form>
        <input id="pwd" type="password" autocomplete="off" style="width: 200px; height: 30px;" />
        <input id="otp" type="text" name="otpCode" autocomplete="off" style="width: 200px; height: 30px;" />
        <input id="regular" type="text" name="firstName" autocomplete="off" style="width: 200px; height: 30px;" />
      </form>
    `);
    const pwdRes = await assessElementVisibility(page.locator('#pwd'));
    const otpRes = await assessElementVisibility(page.locator('#otp'));
    const regRes = await assessElementVisibility(page.locator('#regular'));

    expect(pwdRes.reasons).toContain('autocomplete_off_sensitive');
    expect(otpRes.reasons).toContain('autocomplete_off_sensitive');
    expect(regRes.reasons).toContain('autocomplete_off');
    expect(pwdRes.score).toBeGreaterThan(regRes.score);
    expect(otpRes.score).toBeGreaterThan(regRes.score);
  });

  it('dispatches focus/key/input/blur events and updates Angular classes via fillVerified', async () => {
    await page.setContent(`
      <form>
        <label for="ng-input">Code</label>
        <input id="ng-input" class="ng-untouched ng-pristine ng-invalid" required style="width: 200px; height: 30px;" />
      </form>
    `);
    await page.evaluate(() => {
      const events: string[] = [];
      const el = document.getElementById('ng-input')!;
      for (const ev of ['focus', 'keydown', 'keypress', 'input', 'keyup', 'blur']) {
        el.addEventListener(ev, () => events.push(ev));
      }
      el.addEventListener('input', () => {
        el.classList.remove('ng-pristine', 'ng-invalid');
        el.classList.add('ng-dirty', 'ng-valid');
      });
      el.addEventListener('blur', () => {
        el.classList.remove('ng-untouched');
        el.classList.add('ng-touched');
      });
      (window as unknown as { __events: string[] }).__events = events;
    });

    await fillVerified(page, page.locator('#ng-input'), 'A1', { label: 'ng-input' });

    const events = await page.evaluate(() => (window as unknown as { __events: string[] }).__events);
    expect(events).toEqual(expect.arrayContaining(['focus', 'keydown', 'keypress', 'input', 'keyup', 'blur']));

    const cls = await page.locator('#ng-input').getAttribute('class');
    expect(cls).toContain('ng-touched');
    expect(cls).toContain('ng-dirty');
    expect(cls).toContain('ng-valid');
  });
});
