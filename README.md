[English](./README.md) | [Русский](./README.ru.md)

# playwright-dom-toolkit

Deep **CSS/geometry visibility & honeypot scoring** plus resilient **Angular Material form helpers** (`mat-select`, searchable dropdowns, `matAutocomplete`, `mat-datepicker`, `mat-error`) for Playwright.

## Why?

Playwright's built-in `locator.isVisible()` misses many real-world visibility traps and anti-automation decoys:
- Inputs hidden via cascading parent `opacity < 0.05`, `transform: scale(0)`, `clip-path: inset(100%)`, zero-sized `overflow: hidden` wrappers, negative `text-indent`, or `inert` attributes.
- Earlier DOM-order decoy fields (`tabindex="-1"`, `aria-hidden="true"`, bait `name` attributes) shadowing the real input.
- Custom checkboxes/radios whose native `<input>` is intentionally `opacity: 0` inside a clickable `<label>` or `mat-checkbox`.
- Angular Material overlays (`.cdk-overlay-pane`), typeahead jumps, `mat-datepicker` multi-year/year/month drill-down, and masked inputs that silently drop characters or revert on `blur`.

`playwright-dom-toolkit` splits these into two clean subpaths (`playwright-dom-toolkit/visibility` and `playwright-dom-toolkit/material`).

## Features

- **Stage A Visibility & Honeypot Scoring (`playwright-dom-toolkit/visibility`)**:
  - `assessElementVisibility(locator)` evaluates CSS visibility, cascading opacity, `DOMMatrix` transforms, `clip-path`, ancestor `overflow` clipping, `pointer-events`, off-screen coordinates, and scores candidates by labels, framework bindings, and decoy heuristics.
  - `findBestVisibleLocator(page, selector)` / `pickBestVisibleLocator(page, selector)` pick the highest-scoring real control rather than blindly taking `.first()`.
- **Stage B Hit-Test & Readiness Diagnostics (`playwright-dom-toolkit/visibility`)**:
  - `diagnoseHitTest(locator)` verifies `document.elementFromPoint` actually reaches the control instead of a covering backdrop/spinner/banner.
  - `isControlVisuallyReady(locator, opts?)` catches unhydrated or collapsed controls (`width`/`height` < threshold or missing button label text).
- **Angular Material Form Automation (`playwright-dom-toolkit/material`)**:
  - `pickMatSelect` & `readMatSelectOptions`: supports `strict`, `first`, and `random` matching, CSV OR-keywords, `skipIfAlreadySelected`, disabled-option filtering, and native `<select>` fallback.
  - `pickAutocomplete` & `matchDialCode`: handles searchable CDK overlays, `<input matAutocomplete>`, and international dial codes (`+974`, `974`, `Qatar (+974)`).
  - `fillDate`: auto-detects date format (`DD/MM/YYYY`, `MM/DD/YYYY`, `YYYY-MM-DD`, etc.) from element hints, drives `mat-datepicker` calendars on readonly fields, and verifies calendar model state.
  - `fillVerified`, `readMatErrors`, `assertNoUnfilledRequiredFields`: types character-by-character, normalizes (`trim`, `upper`, `lower`, `digits`) for mask verification, retries once on transient rejections, and validates visible required fields.

## Architecture

```mermaid
flowchart TD
    Selector["Candidate Selector(s)"] --> StageA["Stage A: assessElementVisibility()\nCSS, overflow, scale, labels, decoy score"]
    StageA --> Best["Best-Scoring Locator"]
    Best --> StageB["Stage B: diagnoseHitTest()\nelementFromPoint & transient overlay wait"]
    StageB --> Material["Material Helpers\npickMatSelect / pickAutocomplete / fillDate / fillVerified"]
```

## Installation

```bash
npm install -D playwright-dom-toolkit playwright
```

## Quick Start

### 1. Pick Real Inputs Over DOM Decoys & Verify Click Target

```ts
import {
  findBestVisibleLocator,
  diagnoseHitTest,
} from 'playwright-dom-toolkit/visibility';

const emailInput = await findBestVisibleLocator(page, 'input[name="email"]');
if (emailInput) {
  const hit = await diagnoseHitTest(emailInput);
  if (!hit.ok) {
    console.warn(`Blocked by ${hit.blocker} (${hit.reason})`);
  }
}
```

### 2. Drive Angular Material Forms Reliably

```ts
import {
  fillVerified,
  pickMatSelect,
  pickAutocomplete,
  matchDialCode,
  fillDate,
  assertNoUnfilledRequiredFields,
} from 'playwright-dom-toolkit/material';

await pickMatSelect(page, 'mat-select[formcontrolname="role"]', 'Admin');
await pickAutocomplete(page, 'mat-select[formcontrolname="country"]', 'Netherlands');
await matchDialCode(page, 'mat-select[formcontrolname="dialCode"]', '+31');
await fillDate(page, 'Start Date', '2026-06-15');
await fillVerified(page, page.locator('input[formcontrolname="taxId"]'), 'nl99881', {
  normalize: 'upper',
});
await assertNoUnfilledRequiredFields(page, { scope: 'form#member' });
```

## API Reference

| Export | Module | Description |
| :--- | :--- | :--- |
| `assessElementVisibility(locator)` | `/visibility` | Stage A CSS/geometry inspection and candidate scoring |
| `diagnoseHitTest(locator)` | `/visibility` | Stage B `elementFromPoint` check returning `{ ok, reason, blocker }` |
| `findBestVisibleLocator(page, sel)` | `/visibility` | Returns the highest-scoring visible locator or `null` |
| `isControlVisuallyReady(locator, opts?)` | `/visibility` | Checks minimum rendered dimensions and button text/`aria-label` |
| `resolveVisible(page, selectors, ms)` | `/material` | Polls multiple fallback selectors and returns best visible locator |
| `fillVerified(page, locator, value, opts?)` | `/material` | Types, blurs, normalizes, and verifies DOM value with 1 retry |
| `pickMatSelect(page, sel, pattern, opts?)` | `/material` | Selects CDK `mat-option` or `<select>` in `strict`/`first`/`random` mode |
| `readMatSelectOptions(page, sel, opts?)` | `/material` | Non-destructively reads all/valid options from a select control |
| `pickAutocomplete(page, sel, pattern, opts?)` | `/material` | Searches and selects in `mat-select` search boxes or `<input>` autocomplete |
| `matchDialCode(page, sel, raw, opts?)` | `/material` | Matches dial codes like `+31` or `31` across select/autocomplete/input |
| `fillDate(page, labelOrSel, isoDate, opts?)` | `/material` | Drives `mat-datepicker` or formats typed dates with model verification |
| `readMatErrors(page)` | `/material` | Reads deduplicated visible `mat-error` messages |
| `assertNoUnfilledRequiredFields(page, opts?)` | `/material` | Validates visible required fields while skipping hidden/honeypot controls |

## Testing & Build

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

[MIT](./LICENSE)
